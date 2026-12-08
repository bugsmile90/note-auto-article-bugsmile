---
title: RAGの「検索→再ランキング→生成」を評価用質問で切り分ける：どこで外れたかをPythonで特定する
emoji: 🔍
type: tech
topics:
  - rag
  - python
  - llm
  - evaluation
published: false
---

<!-- autopilot: not published, these checks still failed:
- textlint (line 202): 箇条書き: "である"調 でなければなりません
=> "である"調 であるべき箇所に、次の "ですます"調 の箇所があります: "ます。"
Total:
である  : 0
ですます: 2

- textlint (line 202): 箇条書き: "である"調 でなければなりません
=> "である"調 であるべき箇所に、次の "ですます"調 の箇所があります: "ます"
Total:
である  : 0
ですます: 2

-->

RAGの回答が悪いとき、原因は「検索」「文脈の組み立て」「生成」のどれかに分けられます。評価用質問に正解の参照元を持たせ、段階ごとに合否を機械判定すれば、どこで外れたかを数十行のPythonで集計できます。この記事は、RAGの改善が「プロンプトをいじる」「モデルを替える」で迷走しがちな方に向けた、切り分けの実装と私の判断順の解説です。

## 「回答が悪い」を一括りにすると改善が迷走する

回答が悪いという報告は、実際には性質の違う失敗を含んでいます。

- 正しい文書が検索結果に入っていない（検索で外れ）
- 検索結果には入っているが、LLMに渡す文脈から落ちた（文脈で欠落）
- 文脈に答えがあるのに、LLMが無視した、または文脈にないことを述べた（生成で逸脱）

検索の失敗にプロンプトを足しても直りません。生成の失敗にチャンク分割を調整しても直りません。失敗の段階が分からないまま手を入れると、ある質問は良くなり別の質問が悪くなる、という往復が続きます。

私はRAGを構築する案件で、評価用の質問データを使って検索精度と回答品質を確認しながら改善する進め方を採ってきました。この記事は、その考え方を汎用のコードに落としたものです。

## 評価用質問に正解の参照元を持たせる

切り分けの前提は、各質問に「どの文書のどの部分が根拠か」を持たせることです。回答の正解文だけでは、検索の失敗が判定できません。

```jsonl:eval.jsonl
{"id": "q001", "question": "経費精算の締め日はいつですか", "gold_chunk_ids": ["policy-expense-003"], "must_include": ["毎月25日"]}
{"id": "q002", "question": "在宅勤務の申請は誰に出しますか", "gold_chunk_ids": ["policy-remote-001", "policy-remote-002"], "must_include": ["直属の上長"]}
{"id": "q003", "question": "社内に存在しない制度について", "gold_chunk_ids": [], "must_include": []}
```

- gold_chunk_ids：根拠となるチャンクのID。複数でも可
- must_include：正しい回答に含まれるべき短い語句
- 根拠がない質問（q003）も数件混ぜる。回答を控えるべきケースの確認用

件数は最初は30〜50問で十分です。私なら、実際の問い合わせログや現場の担当者が聞きそうな言い回しから作ります。文書の見出しをそのまま質問にすると、検索が簡単になりすぎて現実を反映しません。

チャンクIDは再インデックスで変わらないよう、文書名と連番のように決定的に付けるのが重要です。ベクトルDBの自動採番を使うと、評価データが毎回壊れます。

## 段階別の判定：検索で外れ・文脈で欠落・生成で逸脱

パイプラインを3つの観測点に分けます。

1. 検索：候補上位K件（たとえば20件）に、正解チャンクが入っているか
2. 文脈：再ランキング後、LLMに実際に渡す上位n件（たとえば5件）に正解チャンクが入っているか
3. 生成：最終回答が must_include を満たし、根拠がない質問では控えているか

判定は上流から順に行い、最初に落ちた段階を失敗段階とします。検索で落ちたなら、その後の段階は評価しません。原因が重なって見えるのを防ぐためです。

- 検索で外れ：正解チャンクが候補K件に1つもない
- 文脈で欠落：候補には入っているが、渡す上位n件に1つもない（再ランキングや文脈の切り詰めが原因）
- 生成で逸脱：文脈に正解があるのに、回答が must_include を満たさない
- 控えるべき質問への回答：生成の逸脱として数える

must_include の文字列一致は粗い判定です。表記ゆれが多い領域では、LLMによる判定を併用します。ただし判定用LLM自体の誤りがあるので、まずは文字列一致で始めて、不一致の一部を人が目視するのが現実的です。

## Pythonで失敗段階を集計するスクリプト

自社のパイプラインを関数として差し込める形にします。依存は標準ライブラリだけです。

```python:diagnose.py
import json
from collections import Counter
from dataclasses import dataclass
from typing import Callable

ABSTAIN_MARKERS = ("情報が見つかりません", "お答えできません")


@dataclass
class Trace:
    retrieved_ids: list[str]  # 検索の候補(上位K件のID)
    context_ids: list[str]    # 再ランキング後にLLMへ渡したID
    answer: str               # 最終回答


def classify(case: dict, trace: Trace) -> str:
    gold = set(case["gold_chunk_ids"])

    # 根拠なし質問:回答を控えたかだけを見る
    if not gold:
        abstained = any(m in trace.answer for m in ABSTAIN_MARKERS)
        return "ok" if abstained else "generation"

    if not gold & set(trace.retrieved_ids):
        return "retrieval"
    if not gold & set(trace.context_ids):
        return "context"
    if all(s in trace.answer for s in case["must_include"]):
        return "ok"
    return "generation"


def run(path: str, pipeline: Callable[[str], Trace]) -> None:
    counts: Counter[str] = Counter()
    failed: dict[str, list[str]] = {}
    with open(path, encoding="utf-8") as f:
        cases = [json.loads(line) for line in f if line.strip()]

    for case in cases:
        trace = pipeline(case["question"])
        stage = classify(case, trace)
        counts[stage] += 1
        if stage != "ok":
            failed.setdefault(stage, []).append(case["id"])

    total = len(cases)
    for stage in ("ok", "retrieval", "context", "generation"):
        print(f"{stage:<11}{counts[stage]:>4} / {total}")
    for stage, ids in failed.items():
        print(f"[{stage}] {', '.join(ids)}")
```

pipeline には、自分のRAGを呼んで Trace を返す関数を渡します。ポイントは、検索結果と再ランキング後の文脈を途中で捕まえて返すことです。

```python:run_eval.py
from diagnose import Trace, run


def my_pipeline(question: str) -> Trace:
    candidates = search(question, k=20)          # 自前の検索(ベクトル/ハイブリッド)
    ranked = rerank(question, candidates)[:5]    # 再ランキング後の上位5件
    answer = generate(question, ranked)          # LLM呼び出し
    return Trace(
        retrieved_ids=[c.id for c in candidates],
        context_ids=[c.id for c in ranked],
        answer=answer,
    )


if __name__ == "__main__":
    run("eval.jsonl", my_pipeline)
```

search・rerank・generate は各自の実装に置き換えてください。再ランキングを使わない構成なら、context_ids を検索結果の先頭n件にすれば同じ判定が使えます。

- 生成の温度は低く固定する。同じ質問で結果が揺れると、集計が読めなくなる
- 失敗した質問IDを出力しているので、そこから個別に原因を読める
- 本番のログに質問・候補ID・文脈ID・回答を残せば、同じ判定を実トラフィックにも流用できる

## 結果の読み方と、私が直す順番

出力は、たとえば次のような形になります（数値は説明用の仮例で、実在の調査結果ではありません）。

```
ok           32 / 50
retrieval    10 / 50
context       3 / 50
generation    5 / 50
```

この例なら、最大の失敗は検索です。私は一般に、次の順で直します。

1. 検索：上流の失敗は下流を全部無効にするため、最初に直す
2. 文脈：再ランキングの効き方、渡す件数、チャンクの切り詰めを見る
3. 生成：プロンプトの指示、引用の強制、回答を控える条件を調整する

### 検索で外れが多いとき

失敗した質問を読み、質問と文書の言い回しの差を確認します。見るべき点は次のとおりです。

- チャンクが長すぎる、または短すぎて意味が薄まっていないか
- PDFなどからのテキスト抽出で、表や見出しが崩れていないか
- 固有名詞や型番の質問で、ベクトル検索だけに頼っていないか（キーワード検索の併用を検討）
- 候補数Kを増やしたら拾えるか（拾えるなら、次の再ランキングで解決できる可能性がある）

### 文脈で欠落が多いとき

Kを増やして検索の通過率が上がると、今度はこの段階が増えがちです。再ランキングモデルの変更、渡す件数nの調整、隣接チャンクの結合を試します。nを増やすとトークン量と生成の迷いも増えるので、必ず3段階とも再集計します。

### 生成で逸脱が多いとき

文脈に答えがあるのに外れるなら、プロンプトの出番です。「文脈にある内容だけで答える」「根拠が足りなければ控える」を明示し、参照元の表示を必須にします。参照元を出させると、人が確認でき、失敗の読み解きも速くなります。

### 一度に一箇所だけ変える

変更は1回に1つにします。複数を同時に変えると、集計が変わっても理由が分かりません。変更ごとにスクリプトを回し、段階別の数字の差分を記録します。

## 本番運用で回す頻度と落とし穴

### 回す頻度

- 検索・チャンク分割・埋め込みモデル・プロンプト・LLMのいずれかを変えるたびに回す
- 文書を大量に追加・更新した後に回す
- 運用中は定期的に、ログから失敗した質問を評価データへ追加する

私なら、変更のたびに回す前提で、CIか手元のコマンド1つで実行できるようにします。手間が増えると誰も回さなくなるためです。

### 落とし穴

- 評価データの古さ：文書が更新されるとgoldのチャンクIDが指す内容が変わる。更新時にIDの対応を点検する
- 件数が少ない：50問では1問の違いで結果が大きく動く。小さな差は誤差とみなし、傾向だけを見る
- 評価データへの過適合：同じ質問に合わせて調整し続けると、本番で外れる。調整用と検証用に分けて持つのが安全
- 判定が甘い：must_include の一致は「それらしい語を含む」だけで通る。不一致と、通ったものの一部を定期的に目視する
- 権限の見落とし：ロール別権限がある場合、ユーザーごとに検索対象が変わる。評価もロールを指定して実行し、見えてはいけない文書が候補に入らないことを別途確認する
- 検索の失敗を埋め込みのせいにしない：抽出やチャンク分割の問題の方が多いと私は考えています。モデル変更の前に、失敗した質問の元文書を実際に読みます

## まとめ

- 「回答が悪い」を、検索・文脈・生成の3段階に分けて数える
- 評価用質問に正解チャンクIDを持たせれば、判定は上流から機械的にできる
- 直す順番は検索、文脈、生成の順で、一度に変えるのは1箇所
- 評価データは育て続け、変更のたびに回す

まず30問を作り、上のスクリプトで失敗段階の内訳を出すところから始めてみてください。

---

私は「AIチャットボット・社内文書検索（RAG）」をお仕事としてお受けしています。今回のように失敗段階を数値で切り分ける評価の仕組みは、RAGを本番で改善し続けるための土台になります。
→ [AIチャットボット・社内文書検索（RAG）について](https://shanaiai.com/services/ai-chatbot/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
