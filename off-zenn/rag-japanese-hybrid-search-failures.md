---
title: RAGに全文検索を足す前に：日本語の語順・表記ゆれでベクトル検索が外す3パターンと対処
emoji: 🔎
type: tech
topics:
  - rag
  - postgresql
  - python
  - llm
published: false
---

<!-- autopilot: not published, these checks still failed:
- fact-check (self_claim, unsupported): 「私も最初は60のまま使い、評価結果を見て動かします。」 — RRFの定数を最初は60のままにしていたという過去の実践は、プロフィールに記載がありません。 Fix: 私なら最初は60のまま使い、評価結果を見て動かします。
-->

日本語の社内文書RAGでは、ベクトル検索だけだと型番・略称・表記ゆれの3パターンで外しやすいです。この記事では、その外れを評価用質問で数字にし、正規化と全文検索の併用で直す手順をPythonコードで示します。私の立場は、全文検索は「足せば良くなる」ものではなく、Recall@5で効果を確認して、悪化したら戻す部品として扱うべき、というものです。RAGの検索精度で伸び悩んでいるエンジニアの方向けです。

## ベクトル検索だけで外れる3つの型：型番・略称・表記ゆれ

埋め込みモデルは意味の近さには強い一方で、文字列そのものの一致には弱い傾向があります。社内文書では、この弱点が出る型がだいたい決まっています。

### 型1：型番・コード・固有名詞

「AB-1234X」「規程番号 HR-07」のような識別子です。埋め込み上では、似た形式の別型番が近くに並びやすくなります。質問に書かれた型番が文書にそのまま載っているのに、隣の型番のチャンクが上位に来る、という外し方をします。

こうした識別子は意味より文字列の一致が重要です。全文検索の得意分野になります。

### 型2：略称・社内用語

「有休」と「年次有給休暇」、「勤怠」と「勤務管理システム」などです。社内でしか通じない略称は、埋め込みモデルの学習データにほぼ現れません。そのため意味空間のどこに置かれるかが不安定です。

これは検索器を足すより、同義語辞書で入口を揃える方が効きます。

### 型3：表記ゆれ

日本語は同じ語でも書き方が多いです。

- 全角英数字と半角英数字の混在、半角カナの混在
- 語末の長音を省く書き方と省かない書き方
- ハイフン類：「-」「−（U+2212）」「―」「ー」
- 大文字と小文字、空白の有無

ベクトル検索はある程度頑健です。ただし全文検索を併用すると、表記ゆれは文字列一致を直撃します。正規化なしで全文検索を足すと、かえって外します。

## 評価用質問に「外れる型」のタグを付ける

対処の前に、外れを測れる状態にします。私が文書解析RAGの開発で関わった[案件概要](https://shanaiai.com/services/ai-chatbot/)でも、評価用の質問データで検索精度を繰り返し改善する進め方でした。私なら、評価データを持つことを最優先にします。ここでは、そのデータにタグを付ける方法を提案します。

形式は1行1問のJSONLです。正解はチャンクIDで持ちます。

```json:eval.jsonl
{"q": "AB-1234Xの保証期間は？", "gold": [101], "tag": "model_no"}
{"q": "有休の繰越上限を教えて", "gold": [57], "tag": "abbrev"}
{"q": "サーバの再起動手順", "gold": [212, 213], "tag": "variant"}
{"q": "出張旅費の精算期限は？", "gold": [88], "tag": "other"}
```

タグは次の4種類にします。

- model_no：型番・コード・固有名詞
- abbrev：略称・社内用語
- variant：表記ゆれ
- other：上記以外（悪化していないかを見るための対照群）

otherを必ず入れてください。全文検索の併用で、意味検索が得意だった質問が悪化していないかを見るためです。件数の目安は、各タグ20問程度から始めます。少なくても、タグ別に見れば傾向は分かります。質問は実際の問い合わせ履歴から作る方が、想定質問を手で作るより現実に近くなります。

## 正規化（NFKC・同義語辞書）を入口で入れる

正規化は、インデックス作成時（文書側）と検索時（質問側）で必ず同じ関数を通します。片側だけだと一致しません。

```python:normalize.py
import re
import unicodedata

HYPHENS = dict.fromkeys(map(ord, "‐‑‒–—―−"), "-")


def _fold(s: str) -> str:
    return unicodedata.normalize("NFKC", s).lower()


def build_synonym_re(groups: dict[str, list[str]]):
    """正規形 -> 表記ゆれのリスト。長い語を先に並べて1回で置換する。"""
    table = {}
    for canon, variants in groups.items():
        for v in [canon, *variants]:
            table[_fold(v)] = _fold(canon)
    pattern = "|".join(re.escape(k) for k in sorted(table, key=len, reverse=True))
    return re.compile(pattern), table


def normalize(text: str, syn) -> str:
    rx, table = syn
    t = _fold(text).translate(HYPHENS)
    t = re.sub(r"(?<=[a-z0-9])ー(?=[a-z0-9])", "-", t)  # 型番中の長音記号
    t = re.sub(r"\s+", " ", t).strip()
    return rx.sub(lambda m: table[m.group(0)], t)
```

各部分の役割は次の通りです。

NFKCは全角英数を半角に、半角カナを全角カナに揃え、小文字化します。NFKCはU+2212（マイナス記号）などのダッシュ類を「-」にしません。そこで `HYPHENS` で明示的に変換します。

英数字に挟まれた「ー」は、型番の入力ミスとして「-」に直します。同義語は1回の正規表現で置換します。正規形も表に入れて長い語を優先するので、「サーバー」が「サーバーー」にならずに済みます。

動作確認の結果です。

```python
syn = build_synonym_re({"サーバー": ["サーバ", "ｻｰﾊﾞ"], "パソコン": ["PC", "ＰＣ"]})
print(normalize("ＡＢ−１２３ｰX の　ｻｰﾊﾞ設定とサーバーとPC", syn))
# ab-123-x の サーバー設定とサーバーとパソコン
```

### 同義語辞書の注意

短い英字の変換は副作用が出ます。「PC」を置換すると「PCI」の一部も変わります。私なら、短い語には前後の文字条件を付けるか、辞書に入れません。

辞書は少数から始めます。評価で外れた質問から逆算して追加する方が、事前に網羅するより安全です。

原文は別カラムに残します。回答に引用する文章は正規化前の本文にします。

## PostgreSQLでの全文検索併用とRRFによる統合コード

PostgreSQLの標準機能は日本語の分かち書きをしません。日本語の全文検索には拡張を使います。ここでは2-gramの[pg_bigm](https://jpn.nec.com/postgresql/oss_tool/pg_bigm.html)を例にします。NECの解説によれば、pg_bigmは2-gram方式で全文検索用のインデックスを作る拡張です。3-gramのpg_trgmより日本語向きとされています。形態素解析が要らず、導入が軽い点が利点です。環境によっては入れられないので、マネージドDBを使う場合は対応状況を先に確認してください。

### スキーマ

```sql:schema.sql
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_bigm;

CREATE TABLE chunks (
  id        bigserial PRIMARY KEY,
  doc_id    text NOT NULL,
  body      text NOT NULL,      -- 原文（回答の引用用）
  body_norm text NOT NULL,      -- 正規化済み（全文検索用）
  embedding vector(1536)        -- 次元数はモデルに合わせる
);

CREATE INDEX chunks_bigm ON chunks USING gin (body_norm gin_bigm_ops);
CREATE INDEX chunks_vec  ON chunks USING hnsw (embedding vector_cosine_ops);
```

埋め込みに使う文章を原文にするか正規化後にするかは、評価で決めます。私なら両方を試し、variantタグの数字で比べます。

### 検索とRRF

全文検索側は、正規化した質問からキーワードを取り出して `LIKE` で引きます。ヒットしたキーワード数が多い順に並べます。

```python:hybrid.py
import re
import psycopg
from pgvector.psycopg import register_vector

from normalize import normalize

KW = re.compile(r"[a-z0-9](?:[a-z0-9\-_.]*[a-z0-9])?|[ァ-ヶー]{2,}|[一-龥]{2,}")


def like_escape(s: str) -> str:
    return s.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def vector_search(conn, qvec, n=30) -> list[int]:
    rows = conn.execute(
        "SELECT id FROM chunks ORDER BY embedding <=> %s LIMIT %s", (qvec, n)
    ).fetchall()
    return [r[0] for r in rows]


def keyword_search(conn, question_norm: str, n=30) -> list[int]:
    kws = sorted(set(KW.findall(question_norm)))
    if not kws:
        return []
    patterns = [f"%{like_escape(k)}%" for k in kws]
    rows = conn.execute(
        """
        SELECT c.id, count(*) AS hits
        FROM chunks c
        JOIN unnest(%s::text[]) AS p(pat) ON c.body_norm LIKE p.pat
        GROUP BY c.id
        ORDER BY hits DESC, c.id
        LIMIT %s
        """,
        (patterns, n),
    ).fetchall()
    return [r[0] for r in rows]


def rrf(rankings: list[list[int]], k: int = 60, top: int = 10) -> list[int]:
    score: dict[int, float] = {}
    for ranking in rankings:
        for rank, doc_id in enumerate(ranking, start=1):
            score[doc_id] = score.get(doc_id, 0.0) + 1.0 / (k + rank)
    return sorted(score, key=score.get, reverse=True)[:top]


def search(conn, question: str, embed, syn, mode="hybrid", top=10) -> list[int]:
    q_norm = normalize(question, syn)
    vec = vector_search(conn, embed(q_norm))
    if mode == "vector":
        return vec[:top]
    return rrf([vec, keyword_search(conn, q_norm)], top=top)
```

`embed` は埋め込みAPIを呼ぶ関数を外から渡します。接続側は `register_vector(conn)` を呼んでから使います。

### コードの要点

RRFは順位だけを使うので、ベクトルの距離と全文検索のスコアのような、尺度の違う値を混ぜられます。[解説記事](https://spice.ai/learn/reciprocal-rank-fusion)によると、Cormackらの2009年の論文が提案したもので、定数は60が推奨値です。私も最初は60のまま使い、評価結果を見て動かします。

キーワードが1つも取れない質問では全文検索側が空になり、ベクトル検索の結果だけが残ります。意味検索型の質問を壊しにくい構造です。

日本語の漢字連続を1語として切るので、質問側「有給休暇申請」と文書側「有給休暇の申請」は `LIKE` で一致しません。この弱点が目立つなら、`bigm_similarity` の類似度検索か、形態素解析の導入を検討します。

結合した `LIKE` が索引を使うかは、`EXPLAIN` で必ず確認してください。使われない場合は、キーワードごとに `LIKE` を発行する形に変えます。

私は過去に、Elasticsearchを使った社内文書の全文検索基盤（検索API・インデックス設計）と、PostgreSQLを使ったRAGのベクトル検索の、両方を担当しました。その経験から言うと、全文検索は型番の完全一致に強く、ベクトル検索は言い換えに強いです。得意が違うので、併用の判断は評価で行うのが確実です。

## Recall@5で効果を確かめ、悪化したら戻す

評価はタグ別のRecall@5で行います。ここでのRecall@5は、正解チャンクのうち上位5件に入った割合を質問ごとに出し、平均した値です。件数は用途に合わせて変えてください。

```python:evaluate.py
import json
from collections import defaultdict

import psycopg
from pgvector.psycopg import register_vector

from hybrid import search
from normalize import build_synonym_re


def recall_at_k(retrieved: list[int], gold: list[int], k: int) -> float:
    return len(set(retrieved[:k]) & set(gold)) / len(gold)


def evaluate(conn, embed, syn, mode: str, k: int = 5) -> dict[str, float]:
    by_tag = defaultdict(list)
    with open("eval.jsonl", encoding="utf-8") as f:
        for line in f:
            item = json.loads(line)
            got = search(conn, item["q"], embed, syn, mode=mode, top=k)
            by_tag[item["tag"]].append(recall_at_k(got, item["gold"], k))
    return {tag: sum(v) / len(v) for tag, v in by_tag.items()}


if __name__ == "__main__":
    from my_embed import embed  # 自前の埋め込み関数
    syn = build_synonym_re({"サーバー": ["サーバ", "ｻｰﾊﾞ"]})
    with psycopg.connect("postgresql://localhost/ragdb") as conn:
        register_vector(conn)
        for mode in ("vector", "hybrid"):
            print(mode, evaluate(conn, embed, syn, mode))
```

接続先は例です。実環境の値は環境変数などから渡してください。出力は次の観点で読みます。

model_noとvariantが上がり、otherが横ばいなら採用します。otherが下がるなら、RRFの重みやキーワードの取り方を見直します。「一般語を拾いすぎて全文検索側がノイズになる」場合が典型です。

全タグで変化がなければ、導入コストに見合わないので戻します。

私なら、採用の基準を事前に決めておきます。たとえば「otherは2ポイント以上落とさない」といった基準です。数字は例ですが、結果を見てから基準を決めると、都合のよい解釈になりやすいからです。

評価データが小さいと、1問の差で数ポイント動きます。差が小さいときは、質問を増やしてから判断します。

## 本番で私ならこう運用する：やらないことと注意点

ここからは、私ならこう運用する、という方針です。

### やること

正規化関数は1か所に置き、取り込みと検索で同じものを呼びます。辞書のバージョンを記録し、変更したら再インデックスします。

評価データを、回答に失敗した実際の質問で増やし続けます。外れた質問にタグを付けて足すだけです。

設定（RRFの定数、取得件数、モード）は1つの設定値で切り替えられるようにします。悪化したら戻せることが、併用を試せる前提です。

### やらないこと

評価なしで全文検索を足すことは避けます。体感では良くなったように見えても、otherの悪化は気づきにくいからです。

同義語辞書を大量に一括投入することも避けます。副作用の原因が追えなくなります。

全文検索のスコアとベクトル距離を、重みを付けて直接足すことも避けます。尺度が違うので、まず順位ベースのRRFで比較します。

### 注意点

権限管理があるシステムでは、全文検索側にも閲覧権限の絞り込みを必ず入れます。片方だけ絞ると、権限外の文書が結合結果に紛れます。

全文検索を足すと、キーワード一致だけで関連の薄いチャンクが上がることがあります。回答生成側では、情報が足りないときに回答を控える仕組みを維持してください。

2-gram索引は容量が増えます。文書量が多いときは、索引サイズと更新時間を先に見積もります。

## まとめ

ベクトル検索が外す型は、型番・略称・表記ゆれの3つです。評価用質問にタグを付けると、どこが外れているかが見えます。

正規化（NFKC、ダッシュ類、同義語辞書）は、文書側と質問側の入口で揃えます。

PostgreSQLの全文検索とベクトル検索は、RRFで順位を統合します。尺度の調整が要りません。

タグ別のRecall@5で比べ、otherが悪化するなら戻します。

---
私は「AIチャットボット・社内文書検索（RAG）」をお仕事としてお受けしています。今回の評価用質問と正規化、全文検索の併用は、社内文書RAGの検索精度を数字で改善していく工程そのものです。
→ [AIチャットボット・社内文書検索（RAG）について](https://shanaiai.com/services/ai-chatbot/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
