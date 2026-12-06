---
title: RAGの「根拠なし回答」をCIで止める：参照元の存在チェックを30行のPythonで入れる
emoji: 🧪
type: tech
topics:
  - rag
  - python
  - llm
  - pytest
  - ai
published: false
---

<!-- autopilot: not published, these checks still failed:
- fact-check (technical, contradicted): 「# verify() の for ループ内、quote_mismatch の判定の前に追加」 — 追加するelifは、quote_mismatchの判定(elif not quote or ...)の前に置くと、空のquoteはmismatchでなくtoo_shortになる。ただ現行のelifの流れでは、短い引用がmismatchより先にtoo_shortで判定され、本文に実在しない短い引用もtoo_short扱いになる。位置の説明と挙動が曖昧。 Fix: 「quote_mismatch の判定の後ろにelifで追加(実在確認後に長さを見る)」のように順序と意図を明記する。
-->

RAGの回答に付く「参照元」は、LLMが書いた文字列にすぎません。そのため、検索で取得していない文書IDを書いたり、取得した文書にない文章を「引用」したりすることがあります。この記事では、参照元が実際に取得したチャンクに存在し、引用文もそのチャンクに含まれているかを、標準ライブラリだけのPython（本体は約30行）とpytestで検証します。CIで落とせる形にして、本番での運用判断まで書きます。RAGを自分で実装していて、参照元表示の信頼性に不安がある方に向けた内容です。

## なぜ「参照元つき」だけでは安心できないのか

参照元の表示は、ユーザーが回答を確認できるようにするための機能です。ただし、表示された参照元が正しいとは限りません。私が想定する失敗は次の3種類です。

- 存在しないIDの捏造：取得結果にない `doc-99` のようなIDを書く
- 引用文の捏造：IDは実在するが、引用した文がそのチャンクに書かれていない
- 根拠の取り違え：IDも引用文も実在するが、回答の主張とは別の話をしている

最初の2つは機械的に検出できます。3つ目は意味の判定が必要なので、この記事の範囲外です。この2つを潰すだけでも、存在しないIDや逐語でない引用は止められます。

私はこれまでの案件で、回答に参照元を表示し、情報が足りないときは回答を控える仕組みを実装してきました。参照元表示は付けて終わりにせず、検証して初めて意味を持つと考えます。以降はその考え方に沿った、私ならこうするという設計です。

## 検証の設計：構造化出力と引用IDの契約

検証するには、回答を機械が読める形で受け取る必要があります。自由文の末尾に「出典：〜」と書かせると、パース自体が不安定になります。そこでLLMには、次のJSONを返す契約を課します。

```json
{
  "answer": "返品は購入後30日以内です[c1]。",
  "citations": [
    {"chunk_id": "c1", "quote": "購入後30日以内であれば返品を受け付けます"}
  ],
  "abstained": false
}
```

契約は次の4点です。

- チャンクIDはプロンプトに渡した `c1`、`c2` などだけを使う
- 回答文中の根拠位置には `[c1]` の形で印を付ける
- `quote` はチャンク本文からの逐語的な抜粋にする（言い換え禁止）
- 根拠が足りないときは `abstained: true` とし、`citations` は空にする

JSONの形式自体は、各LLM APIのスキーマ指定機能で強制できます。ただ、スキーマが守らせられるのは型までです。IDが実在するかや、引用が本文にあるかは、アプリ側で検証するしかありません。

検証側に必要なのは、その回答を生成した時点で実際に取得したチャンクの `{chunk_id: text}` です。再検索した結果ではなく、生成時のスナップショットを使ってください。再検索すると順位や内容が変わり、検証がぶれます。

## 30行で書く参照元存在チェック

次が検証本体です。標準ライブラリだけで動きます。

```python:verify.py
import re
import unicodedata

MARK = re.compile(r"\[(c\d+)\]")


def norm(s: str) -> str:
    """全角半角の揺れと空白・改行の差を吸収する。"""
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", s))


def verify(resp: dict, chunks: dict[str, str]) -> list[str]:
    """違反コードのリストを返す。空なら合格。"""
    cites = resp.get("citations", [])
    if resp.get("abstained"):
        return ["abstained_with_citation"] if cites else []

    errors = []
    if not cites:
        errors.append("no_citation")
    for c in cites:
        cid, quote = c.get("chunk_id"), c.get("quote", "")
        if cid not in chunks:
            errors.append(f"unknown_chunk:{cid}")
        elif not quote or norm(quote) not in norm(chunks[cid]):
            errors.append(f"quote_mismatch:{cid}")

    cited = {c.get("chunk_id") for c in cites}
    for m in MARK.findall(resp.get("answer", "")):
        if m not in cited:
            errors.append(f"unlisted_marker:{m}")
    return errors
```

各部分の役割は次のとおりです。

- `norm`：NFKC正規化で全角英数と半角英数の差を吸収し、空白を全部除く。PDF抽出由来の改行や空白の揺れによる誤検知を防ぐ
- `abstained` の分岐：回答を控えた場合は、引用が付いていたら矛盾として扱う。控えるべき場面で根拠を並べる挙動は、捏造の兆候である
- `unknown_chunk`：取得結果に存在しないIDを検出する。これが最初の失敗モードである
- `quote_mismatch`：IDは実在しても、引用文がそのチャンクに含まれない場合を検出する
- `unlisted_marker`：本文中の `[c3]` が `citations` に載っていない場合を検出する

戻り値を例外ではなくコードのリストにしているのは、集計とログに使いたいからです。どの違反が何件出たかを数えられます。

## 引用文の部分一致で「根拠になっているか」を確かめる

`norm(quote) in norm(chunk)` は、引用がチャンクの逐語的な一部であることを確かめています。これは「根拠になっているか」の最低条件です。ここで気を付ける点が3つあります。

- 短すぎる引用は素通りする。「は」のような1文字でも部分一致するため、契約で最小長（たとえば10文字）を決め、それ未満は `quote_too_short` にするのが安全である
- 逐語を要求すると、LLMが少し言い換えただけで落ちる。プロンプトで「一字一句コピーする」と明示し、それでも落ちる割合を測るとよい
- 部分一致は、回答の主張が引用と合っているかまでは見ない。これは上で述べた3つ目の失敗モードである

最小長のチェックは数行で足せます。

```python:verify.py
MIN_QUOTE = 10

# verify() の for ループ内、quote_mismatch の判定の前に追加
# elif len(norm(quote)) < MIN_QUOTE:
#     errors.append(f"quote_too_short:{cid}")
```

主張と引用の意味的な一致は、別のLLMに判定させる方法もあります。ただ、判定側もブレるため、私ならCIの必須ゲートにはしません。機械的な検査を必須にし、意味判定は参考指標としてレポートに出すだけにします。

## pytestとCIへの組み込みと、閾値の決め方

まず、検証関数そのものの単体テストを書きます。捏造を実際に検出できることを確かめる、検査の検査です。

```python:tests/test_verify.py
from verify import verify

CHUNKS = {"c1": "購入後30日以内であれば返品を受け付けます。", "c2": "送料は当社が負担します。"}


def test_ok():
    resp = {"answer": "30日以内です[c1]。",
            "citations": [{"chunk_id": "c1", "quote": "購入後30日以内であれば返品を受け付けます"}],
            "abstained": False}
    assert verify(resp, CHUNKS) == []


def test_unknown_chunk():
    resp = {"answer": "可能です[c9]。",
            "citations": [{"chunk_id": "c9", "quote": "返品可能"}],
            "abstained": False}
    assert "unknown_chunk:c9" in verify(resp, CHUNKS)


def test_fabricated_quote():
    resp = {"answer": "無料です[c2]。",
            "citations": [{"chunk_id": "c2", "quote": "返品の送料も無料です"}],
            "abstained": False}
    assert "quote_mismatch:c2" in verify(resp, CHUNKS)
```

次に、評価用の質問データを実際のパイプラインに流すテストです。`app.rag.run_rag` は自分のRAGの入口に置き換えてください。質問を受け取り、回答JSONと、生成時に取得したチャンクの辞書を返す関数とします。

```python:tests/test_rag_citations.py
import json
import os
import pathlib

from app.rag import run_rag  # (resp, chunks) を返す想定
from verify import verify

CASES = [
    json.loads(line)
    for line in pathlib.Path("tests/eval.jsonl").read_text("utf-8").splitlines()
    if line.strip()
]
MAX_FAIL_RATE = float(os.environ.get("MAX_FAIL_RATE", "0"))


def test_citation_integrity():
    failures = {}
    for case in CASES:
        resp, chunks = run_rag(case["question"])
        errors = verify(resp, chunks)
        if errors:
            failures[case["question"]] = errors
    rate = len(failures) / len(CASES)
    detail = json.dumps(failures, ensure_ascii=False, indent=2)
    assert rate <= MAX_FAIL_RATE, f"fail_rate={rate:.3f}\n{detail}"
```

ケース単位でパラメータ化せず、集計して閾値と比べる形にしています。LLMの出力は実行ごとに揺れるので、1件でも落ちたら即失敗にすると、CIが不安定になるためです。失敗時は違反コードを全件メッセージに出し、原因をすぐ追えるようにします。

### 閾値の決め方

私なら次の順で決めます。

- 最初は `MAX_FAIL_RATE=0` で評価データ全件を流し、現状の失敗率とコード別の内訳を見る
- `unknown_chunk` と `unlisted_marker` は、原則ゼロ許容にする。プロンプトやスキーマの不備で出ることが多く、直せるため
- `quote_mismatch` は、改善の過程で現実的な値（たとえば現状の失敗率の少し上）を一時的な閾値にし、段階的に下げる
- 評価データには、答えが文書にない質問も混ぜる。控える挙動の検証が目的

CIでの実行は、LLM APIを呼ぶためコストと時間がかかります。そのため、プロンプト・検索設定・モデルを変えるPRだけに限定する運用が現実的です。それ以外は、単体テストだけを毎回回します。

## 私が本番で採る運用：検知後の挙動とログ

CIが守るのは評価データの範囲だけです。本番では未知の質問が来るので、同じ `verify` をリクエスト時にも走らせます。私ならこう設計します。

- 違反を検知したら、その回答をそのまま表示しない
- まず1回だけ再生成する。違反コードをプロンプトに添えて、使えるIDを再提示する
- 再生成でも違反なら、「根拠を確認できなかったため回答できません」と返す。誤った参照元を見せるより、控える方が安全
- 検索結果が空のときは、LLMを呼ばずに控える応答を返す

ログには次を残します。

- リクエストID、質問、取得したチャンクIDの一覧
- 回答JSON全体と、`verify` が返した違反コード
- 再生成の有無と、最終的に表示したか控えたか

質問や回答には個人情報や機密が含まれ得ます。保存期間とマスキングは、運用ルールに合わせて決めてください。マルチテナントの環境では、ログもテナント単位で分離して、他社のチャンク本文が混ざらないようにします。

ログは、違反コード別の件数を日次で集計します。`unknown_chunk` が急に増えたら、プロンプトの変更やモデル更新の影響を疑えます。控えた件数が増えたときは、検索側の問題（インデックスの欠落など）を先に調べます。

### 落とし穴

- チャンクの前処理がずれる：生成時と検証時でチャンク本文が違うと誤検知する。生成時のスナップショットを必ず使う
- 正規化が弱い：PDF由来の合字や特殊空白で落ちることがある。落ちた実例を見てから `norm` を拡張する
- 長い引用を要求しすぎる：チャンクをまたぐ引用は一致しない。引用は1チャンク内に収めるよう契約に書く
- 検証を通ったことを「正しい」と誤解する：この検査が保証するのは参照元の実在と引用の逐語一致まで。内容の正しさは評価データでの人手確認が別に必要

## まとめ

参照元つきのRAGでも、IDや引用文はLLMの生成物なので、実在を機械的に確かめる必要があります。回答をJSONの契約で受け取り、取得チャンクと突き合わせれば、約30行で、存在しないIDと逐語でない引用を検出できます。CIでは集計して閾値で判定し、本番では同じ検証を再生成と控えの判断に使います。まずは手元の評価データで、現状の失敗率を測ってみてください。

---
私は「AIチャットボット・社内文書検索（RAG）」をお仕事としてお受けしています。参照元の検証をCIと本番ログに組み込む設計は、社内文書検索の回答を安心して使える状態にするための実装です。
→ [AIチャットボット・社内文書検索（RAG）について](https://shanaiai.com/services/ai-chatbot/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
