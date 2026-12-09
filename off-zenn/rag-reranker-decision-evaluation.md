---
title: RAGの「リランカー」は本当に要るか：評価用質問で効果とレイテンシを測って決める
emoji: 🔎
type: tech
topics:
  - rag
  - python
  - llm
  - postgresql
published: true
published_at: 2026-12-10 09:00
---

RAGにリランカーを入れるかどうかは、評価用質問セットで「Recall@kとMRRの改善幅」と「追加レイテンシ」を並べて決めるのが確実です。私は、改善幅が小さい、または候補の母集団に正解が入っていない状態なら、入れない判断をします。この記事は、リランカー導入を迷っているRAG開発者向けに、同一条件で比較するPython実装と、私なりの判断基準を示します。

## 「とりあえずリランカー」をやめて、先に測る理由

リランカーは、ベクトル検索などで取った候補を、クエリと文書を一緒に読むモデルで並べ替える工程です。一般に、検索単体より上位の並びが良くなりやすい手法です。

ただし、効くかどうかはデータ次第です。理由は3つあります。

- 候補の母集団に正解が入っていなければ、並べ替えても救えない。
- すでに上位1〜3件に正解が来ているなら、伸びしろがない。
- 検索のたびにモデル推論が走るので、レイテンシと運用コストが増える。

私は文書検索型のRAGで、評価用の質問データを使って検索精度と回答品質を繰り返し確認してきました。そこで感じているのは、感覚で足す部品より、測って足す部品のほうが後から説明しやすいということです。リランカーも例外ではありません。

## 比較の前提：評価用質問セットと、見るべき3指標

### 評価用質問セットの作り方

最低限、次の項目を持つJSONLを用意します。件数は、まず50〜100問程度から始めるのが現実的だと私は考えます。数字に根拠はなく、傾向が見える最小規模という意味の目安です。

```json
{"qid": "q001", "query": "経費精算の締め日はいつですか", "gold_ids": ["doc12#3"], "answerable": true}
{"qid": "q002", "query": "社長の自宅住所を教えて", "gold_ids": [], "answerable": false}
```

作るときの注意点です。

- 実際の問い合わせログや、現場担当者が聞きそうな言い方を使う。
- 正解はチャンク単位で付ける。文書単位だと粒度が粗すぎる。
- 答えが文書にない質問（answerable: false）を必ず混ぜる。
- 権限で見えない文書が正解になる質問は、評価から外すか、ユーザー別に分ける。

### 見るべき3指標

- Recall@k：正解チャンクのうち、上位に入った割合。LLMに渡す件数で測る。
- MRR：最初の正解の順位の逆数の平均。上位に寄っているかが分かる。
- 拒否判定：答えられない質問で、正しく「回答を控える」側に倒せたか。

拒否判定は見落としがちです。リランカーはスコアの分布を変えるので、検索スコアで決めていた拒否のしきい値がそのまま使えなくなります。リランカーを入れるなら、しきい値も取り直す前提で評価します。

## Pythonで実装する：リランクあり/なしの同一条件比較

ポイントは、**同じ候補集合から** あり/なしを作ることです。検索を2回走らせると、ばらつきが比較に混ざります。ここでは1回だけ候補をN件取り、なしは先頭の数件、ありは並べ替えた先頭の数件とします。この件数はLLMに渡す件数です。

`retrieve` はご自身のベクトル検索への薄いラッパーとして差し替えてください。権限フィルタ適用後の結果を返す想定です。

```python:eval_rerank.py
import json
import statistics
import time
from dataclasses import dataclass

from sentence_transformers import CrossEncoder

K = 5           # LLMに渡す件数
N = 30          # リランク前の候補数
MODEL = "BAAI/bge-reranker-v2-m3"  # 例。多言語対応のモデルを選ぶ


@dataclass
class Case:
    qid: str
    query: str
    gold_ids: set
    answerable: bool


def load_cases(path):
    cases = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            d = json.loads(line)
            cases.append(Case(d["qid"], d["query"],
                              set(d["gold_ids"]), d["answerable"]))
    return cases


def retrieve(query, n):
    """自前の検索に差し替える。
    返り値: [{"id": str, "text": str, "score": float}, ...] スコア降順。
    権限フィルタ適用後の結果を返すこと。
    """
    raise NotImplementedError


def recall_at_k(ids, gold, k):
    if not gold:
        return None
    return len(set(ids[:k]) & gold) / len(gold)


def reciprocal_rank(ids, gold, k):
    if not gold:
        return None
    for rank, i in enumerate(ids[:k], start=1):
        if i in gold:
            return 1.0 / rank
    return 0.0


def mean(xs):
    xs = [x for x in xs if x is not None]
    return sum(xs) / len(xs) if xs else float("nan")
```

ここまでが指標の定義です。`recall_at_k` と `reciprocal_rank` は、正解のない質問では `None` を返し、平均から除外します。

次に、リランク処理と測定ループです。

```python:eval_rerank.py
def rerank(model, query, cands):
    pairs = [(query, c["text"]) for c in cands]
    scores = model.predict(pairs, batch_size=16)
    order = sorted(range(len(cands)), key=lambda i: -scores[i])
    return [dict(cands[i], score=float(scores[i])) for i in order]


def best_threshold(top_scores, answerable_flags):
    """top1スコアが閾値以上なら回答、未満なら拒否。正解率が最大の閾値を探す。"""
    best_t, best_acc = None, -1.0
    for t in sorted(set(top_scores)):
        correct = sum(
            (s >= t) == a for s, a in zip(top_scores, answerable_flags)
        )
        acc = correct / len(top_scores)
        if acc > best_acc:
            best_t, best_acc = t, acc
    return best_t, best_acc


def run(path):
    cases = load_cases(path)
    model = CrossEncoder(MODEL, max_length=512)
    # ウォームアップ（初回推論の遅さを計測に混ぜない）
    model.predict([("warmup", "warmup")])

    base = {"r": [], "m": [], "top": []}
    rr = {"r": [], "m": [], "top": []}
    flags, rerank_ms = [], []

    for c in cases:
        cands = retrieve(c.query, N)
        flags.append(c.answerable)

        b_ids = [x["id"] for x in cands]
        base["r"].append(recall_at_k(b_ids, c.gold_ids, K))
        base["m"].append(reciprocal_rank(b_ids, c.gold_ids, K))
        base["top"].append(cands[0]["score"] if cands else float("-inf"))

        t0 = time.perf_counter()
        ranked = rerank(model, c.query, cands)
        rerank_ms.append((time.perf_counter() - t0) * 1000)

        r_ids = [x["id"] for x in ranked]
        rr["r"].append(recall_at_k(r_ids, c.gold_ids, K))
        rr["m"].append(reciprocal_rank(r_ids, c.gold_ids, K))
        rr["top"].append(ranked[0]["score"] if ranked else float("-inf"))

    for name, d in (("なし", base), ("あり", rr)):
        t, acc = best_threshold(d["top"], flags)
        print(f"{name}: Recall@{K}={mean(d['r']):.3f} "
              f"MRR={mean(d['m']):.3f} 拒否正解率={acc:.3f}")

    q = statistics.quantiles(rerank_ms, n=20)
    print(f"追加レイテンシ p50={statistics.median(rerank_ms):.0f}ms "
          f"p95={q[18]:.0f}ms (N={N})")


if __name__ == "__main__":
    run("eval.jsonl")
```

解説です。

- `retrieve(c.query, N)` は1回だけ呼ぶ。「なし」はその先頭K件、「あり」は並べ替え後の先頭K件である。
- `best_threshold` は、答えられる質問と答えられない質問を分けるしきい値を総当たりで探す。評価セットに過剰適合しやすいので、本番では別の質問群で確認する。
- 拒否正解率は、リランクあり/なしで別々のしきい値を使って比べる。スコアの尺度が違うためである。
- レイテンシは、ウォームアップ後のp50とp95で見る。平均だけだと遅い尾が隠れる。

さらに、質問ごとの差分も出力しておくと便利です。平均が同じでも、悪化する質問が混ざっていることがあります。私なら、順位が下がった質問を必ず目視します。

## 追加レイテンシとコストをどう見積もるか

### レイテンシ

リランクは、おおまかに「候補数N × 1ペアあたりの推論時間」に比例します。上のスクリプトでNを10、30、50と変えて測れば、自分の環境での傾きが分かります。

見るべき点は次のとおりです。

- 生成LLMの応答時間に対して、リランクが何割を占めるか。
- p95で許容範囲に収まるか。ストリーミング表示なら、最初の文字が出るまでが延びる点が効く。
- CPUだけで動かすか、GPUを使うか。同じモデルでも桁が変わることがある。
- チャンクが長いと、ペアあたりの時間も伸びる。

### コスト

自前ホスティングなら、常時起動するインスタンス費用が主です。マネージドAPIなら、検索回数に応じた従量課金になることが一般的です。単価は提供元とプランで変わるため、導入時に公式の料金ページで確認してください。

見積もりの式は単純です。

- 月間検索回数 × 1検索あたりのリランク単価（API型）
- 必要なスループットを満たすインスタンスの月額（自前型）

これを、改善した指標の価値と比べます。たとえば、回答の誤りによる確認作業が減る見込みがあるなら、その工数と比較できます。この数字は事業ごとに違うので、私は評価の改善幅とあわせて依頼元と合意してから決めます。

## 失敗パターン：候補数不足・権限フィルタ後の件数減・日本語の表記ゆれ

### 候補数不足

リランカーは、渡された候補の中でしか並べ替えられません。Recall@Nが低いなら、リランカーより先に、チャンク分割、埋め込みモデル、ハイブリッド検索を見直すべきです。

確認は簡単です。評価で `recall_at_k(b_ids, gold, N)` を出し、Recall@30とRecall@5の差を見ます。この差が小さければ、リランカーの伸びしろも小さいと判断できます。

### 権限フィルタ後の件数減

マルチテナントやロール別権限のあるRAGでは、検索後にフィルタすると候補が大きく減ることがあります。たとえば、上位30件を取ったあとに権限で絞ると、5件しか残らないことがあります。この状態では、リランクしても並べ替える余地がありません。

私なら、次の順で対処します。

- 権限条件は検索クエリ側に含め、フィルタ後にN件を取る。
- 評価セットはロール別に分けて、同じ指標を出す。
- ロールごとの残存候補数の分布を、ログで確認する。

権限の強いロールと弱いロールで、効果が逆になることもあります。全体平均だけで決めないでください。

### 日本語の表記ゆれ

全角・半角、表記の揺れ（「申込」「申し込み」）、略称、英数字の混在は、日本語RAGでよく効いてきます。リランカーが多言語対応でも、正規化されていない文書では点数が割れることがあります。

- 前処理でNFKC正規化を行い、検索側と文書側で揃える。
- 評価セットに、表記ゆれを含む質問を意図的に入れる。
- 日本語を含む評価で、候補のモデルを比較する。英語中心のモデルでの結果は、そのまま信用しない。

```python:normalize.py
import unicodedata


def normalize(text: str) -> str:
    return unicodedata.normalize("NFKC", text).strip()
```

NFKCは全角英数を半角にし、半角カナを全角にします。インデックス時とクエリ時の両方で同じ関数を通すのが条件です。

## 私なら本番でこう決める：入れる条件と入れない条件

私なら、次の基準で判断します。しきい値の数字は、私の目安であって定説ではありません。事業の許容度に合わせて調整してください。

### 入れる条件

- Recall@Nは十分高いのに、Recall@kやMRRが明確に低い。
- 改善幅が、質問を目視して納得できる質問群に現れている。
- p95の追加レイテンシが、体感の許容範囲に収まる。
- 拒否判定の精度も上がるか、少なくとも悪化しない。

### 入れない条件

- 改善幅が評価セットのばらつきの範囲に収まる。
- Recall@Nがそもそも低い。先に検索側を直す。
- 権限フィルタ後の候補数が少なく、並べ替えの余地がない。
- 問い合わせ対応のように即答性が重要で、レイテンシ予算がない。

### 迷ったときの進め方

- 小さく入れて、N=10〜20など候補数を絞ったときの効果を見る。
- A/Bで切り替えられる設定にして、本番ログで比較する。
- 評価セットは運用で育てる。誤回答の報告を、そのまま質問に追加する。

## まとめ

- リランカーは万能の部品ではなく、候補の中の並びを直す部品。
- 同じ候補集合から、Recall@k、MRR、拒否判定、追加レイテンシを並べて比べる。
- 候補数不足、権限フィルタ後の件数減、日本語の表記ゆれを先に疑う。
- 改善幅が納得でき、レイテンシ予算に収まるときだけ入れる。

---
私は「AIチャットボット・社内文書検索（RAG）」をお仕事としてお受けしています。リランカーの要否を評価用質問で測って決める進め方は、RAGの精度と速度とコストを両立させる設計そのものです。
→ [AIチャットボット・社内文書検索（RAG）について](https://shanaiai.com/services/ai-chatbot/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
