---
title: RAGのチャンクにメタデータを持たせて権限・鮮度で絞る：検索前フィルタの設計と落とし穴
emoji: 🧭
type: tech
topics:
  - rag
  - postgresql
  - pgvector
  - python
  - llm
published: false
---

<!-- autopilot: not published, these checks still failed:
- validate: statistics (10%) but no source links: link the survey or study
-->

RAGの権限・鮮度制御は、チャンクに「テナント・ロール・文書版・有効期間」の4種類のメタデータを持たせ、ベクトル検索のWHERE句で絞るのが私の基本方針です。ただしPostgreSQL/pgvectorでは、近似インデックス（HNSW・IVFFlat）に絞り込みを足すと「結果が0件になる」落とし穴があります。この記事では、テーブル設計とSQL、失敗モード、評価の方法、運用チェックリストまでをまとめます。社内文書検索やマルチテナントRAGを作るエンジニア向けです。

## なぜ「検索後に絞る」ではなく「検索前に絞る」のか

検索後フィルタとは、ベクトル検索で上位の候補を取り、その後に権限や有効期限で落とす方式です。実装は簡単ですが、問題が3つあります。

- 上位の候補の多くが権限外だと、残りが数件か0件になる
- 権限外の文書がLLMに渡る経路が一瞬でもできる。実装ミスが漏えいに直結する
- 古い版と新しい版が上位を奪い合い、新しい版が落ちる

検索前フィルタは、候補集合を「このユーザーが見てよく、いま有効な文書」に限定してから類似度順に並べます。権限を満たさないチャンクは、検索結果にもプロンプトにも入りません。マルチテナントでは、この性質が安全側に働きます。

ただし用語に注意が必要です。[pgvectorのREADME](https://github.com/pgvector/pgvector/blob/master/README.md)には、近似インデックスでは、インデックスのスキャン後にフィルタが適用されると説明されています。SQLでWHEREを書いても、内部では「近傍候補を取ってから絞る」動きになり得ます。つまり検索前フィルタは、書き方だけでなくインデックスの設定まで含めて設計する必要があります。詳しくは失敗モードの節で扱います。

## チャンクに持たせるメタデータ項目と、持たせないもの

### 持たせる項目

- tenant_id：企業などの分離単位。必須で、NULLを許さない
- allowed_roles：閲覧を許すロールの配列。個人ではなくロールやグループで持つ
- doc_id と version：同じ文書の版を区別する
- valid_from と valid_to：有効期間。valid_toがNULLなら無期限
- source_uri と page などの出典情報：回答の参照元表示に使う

### 持たせないもの

- ユーザー単位の許可リスト：人事異動や退職のたびに全チャンクの更新が必要になる。ロール・グループ単位に留め、ユーザーからロールへの解決は検索時に行う
- 頻繁に変わる状態（承認ステータスなど）：変更のたびに大量のチャンクを書き換えることになる。文書テーブル側に置き、結合や最終確認で見る方が安全
- 本文の全文コピーや機微情報そのもの：メタデータは絞り込み用。見せてよいかの判断材料だけを持たせる

私なら、チャンクに持たせるのは「検索時にインデックスの近くで絞りたい、変更頻度の低い属性」だけにします。変わりやすいものは正本（文書テーブルや権限管理側）に置き、候補を取った後に確認します。

## PostgreSQLのテーブル設計とフィルタ付きベクトル検索のSQL

pgvectorを前提にします。次元数は使う埋め込みモデルに合わせてください。以下は例として1536次元にしています。

```sql:schema.sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE documents (
  doc_id      text NOT NULL,
  version     int  NOT NULL,
  tenant_id   uuid NOT NULL,
  allowed_roles text[] NOT NULL,
  valid_from  timestamptz NOT NULL,
  valid_to    timestamptz,
  PRIMARY KEY (doc_id, version)
);

CREATE TABLE chunks (
  chunk_id    bigserial PRIMARY KEY,
  doc_id      text NOT NULL,
  version     int  NOT NULL,
  tenant_id   uuid NOT NULL,
  allowed_roles text[] NOT NULL,
  valid_from  timestamptz NOT NULL,
  valid_to    timestamptz,
  content     text NOT NULL,
  embedding   vector(1536) NOT NULL,
  FOREIGN KEY (doc_id, version) REFERENCES documents (doc_id, version)
);

CREATE INDEX chunks_embedding_hnsw
  ON chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX chunks_tenant_idx ON chunks (tenant_id);
CREATE INDEX chunks_roles_gin ON chunks USING gin (allowed_roles);
```

要点は次のとおりです。

- テナントと権限と有効期間を、documentsとchunksの両方に持たせている。更新時は同じトランザクションで両方を更新する
- 版は「古い版のvalid_toを新版のvalid_fromに設定する」ことで切り替える。フラグを別に持たず、期間だけで有効性を判断すると、状態が二重にならず不整合が減る
- 全チャンクにHNSWを1本張る構成は簡単だが、テナント数が多いと絞り込みが厳しくなる。分離単位が明確なら、テナントでのパーティション分割も候補になる

検索SQLは次の形です。

```sql:search.sql
SELECT chunk_id, doc_id, version, content,
       embedding <=> $1 AS distance
FROM chunks
WHERE tenant_id = $2
  AND allowed_roles && $3::text[]
  AND valid_from <= now()
  AND (valid_to IS NULL OR valid_to > now())
ORDER BY embedding <=> $1
LIMIT 8;
```

- $1はクエリの埋め込み、$2は認証済みセッションから得たテナントID、$3はユーザーのロール配列
- $2と$3はクライアントの入力ではなく、サーバー側で認証情報から解決する。LLMにも渡さないことが重要
- `&&` は配列の重なり判定。ロールが1つでも一致すれば通る

### アプリ側の呼び出し例

```python:search.py
import psycopg

def search(conn: psycopg.Connection, qvec: list[float],
           tenant_id: str, roles: list[str], limit: int = 8):
    vec = "[" + ",".join(map(str, qvec)) + "]"
    with conn.transaction():
        # トランザクション内だけ反復スキャンを有効にする
        conn.execute("SET LOCAL hnsw.iterative_scan = 'relaxed_order'")
        conn.execute("SET LOCAL hnsw.max_scan_tuples = 20000")
        rows = conn.execute(
            """
            SELECT chunk_id, doc_id, version, content
            FROM chunks
            WHERE tenant_id = %s
              AND allowed_roles && %s::text[]
              AND valid_from <= now()
              AND (valid_to IS NULL OR valid_to > now())
            ORDER BY embedding <=> %s::vector
            LIMIT %s
            """,
            (tenant_id, roles, vec, limit),
        ).fetchall()
    return rows
```

`SET LOCAL` は、そのトランザクションの間だけ設定を変えます。コネクションプールを使う場合に、設定が他のリクエストへ漏れません。

## 失敗モード：0件・古い版の混入・権限変更の反映遅れ

### 1. フィルタが効きすぎて0件、または件数不足になる

最も多い失敗です。[pgvectorのREADME](https://github.com/pgvector/pgvector/blob/master/README.md)では、HNSWの既定の候補リスト（hnsw.ef_search）は40で、条件に合う行が10%なら平均で4行しか一致しないという例が示されています。フィルタが厳しいテナントや、権限の狭いロールほど件数が減ります。

対策は次のとおりです。

- pgvector 0.8.0以降の反復インデックススキャンを使う。必要な件数が見つかるまで、インデックスを自動でさらにスキャンする。上限は hnsw.max_scan_tuples で決まる
- strict_order は距離順を厳密に保ち、relaxed_order は順序が多少前後する代わりに速くなる。後者を使う場合は、取得後にアプリ側で距離順に並べ直す
- 絞り込みが極端に厳しい（対象が少ない）場合は、近似インデックスを使わず正確な検索の方が速いこともある。テナント単位のパーティションや部分インデックスも選択肢

もう1点、私なら「0件のとき条件を緩めて再検索」は実装しません。権限や期間を緩める再試行は、漏えいや失効文書の混入に直結するからです。0件なら「該当する情報が見つかりませんでした」と答えて終わらせます。

### 2. 古い版の混入

新版を取り込んでも旧版のvalid_toを閉じ忘れると、旧版と新版の両方が検索対象に残ります。矛盾した内容がコンテキストに並び、LLMがどちらかを選んでしまいます。

- 版の切り替えは、旧版の終了と新版の登録を1トランザクションで行う
- 定期ジョブで「同じdoc_idに有効な版が2つ以上ある」行を検出する
- 次のSQLは、その検出の例

```sql:check_duplicate_versions.sql
SELECT doc_id, count(*)
FROM documents
WHERE valid_from <= now()
  AND (valid_to IS NULL OR valid_to > now())
GROUP BY doc_id
HAVING count(*) > 1;
```

結果が1行でも出たら、取り込み処理の不具合として扱います。

### 3. 権限変更の反映遅れ

文書の公開範囲を変えても、チャンク側のallowed_rolesが更新されなければ、旧権限のまま検索されます。ベクトルの再計算は不要でも、メタデータの更新は必要です。

- 権限変更は文書単位で全チャンクのallowed_rolesを更新するジョブにし、失敗したらリトライする
- 反映遅れの窓を許容できない場合は、取得したチャンクの doc_id を正本の権限情報と照合する最終確認を入れる。これは二重の安全策
- 文書の削除や公開停止は、物理削除ではなくまず valid_to を過去にして即時に検索から外す

ユーザー側のロール変更は、検索時にロールを解決する設計なら遅れが出ません。チャンクにユーザー単位の情報を持たせない理由はここにもあります。

## 評価用質問で効果と副作用を測る

フィルタは「効きすぎ」と「効かなさすぎ」の両方が起こります。そのため、評価用の質問データに権限と時点の情報を持たせて測ります。私は、案件でも評価用データセットを使った品質検証を整備してきました。ここで述べる指標の内容は、そのうえでの私の推奨です。

評価データの各行には次の項目を持たせます。

- 質問文
- 質問者のテナントとロール
- 質問の基準日時
- 正解として期待する doc_id と version（なければ空）
- 取得されてはいけない doc_id の一覧

測る指標は次の4つです。

- 正解文書が上位の取得結果に入る割合（フィルタあり／なしで比較）
- 0件になった質問の割合
- 取得されてはいけない文書が1件でも入った件数。目標は常に0
- 旧版が1件でも入った件数。目標は常に0

「漏えい0件」と「旧版0件」はしきい値の議論をせず、1件でも出たらリリースを止めます。一方、再現率と0件率は、フィルタを入れる前後の差を見て、反復スキャンの設定（max_scan_tuplesなど）を調整します。

テストでは、あえて他テナントの似た文書を混ぜたデータを用意すると効果的です。たとえば、全テナントに同じ名前の「就業規則」を置き、内容を少しずつ変えておきます。分離に不備があれば、すぐに他テナントの内容が出て分かります。

## 本番で私が採る判断と運用チェックリスト

### 判断

- テナント・ロール・有効期間は、WHERE句で必ず検索時に絞る。検索後フィルタだけに頼らない
- tenant_idとロールはサーバー側で認証情報から決め、LLMやクライアント入力には触らせない
- 0件のときは条件を緩めず、回答を控える
- 変わりやすい権限情報は正本に置き、検索後に最終確認する構成を基本とする
- 反復スキャンはSET LOCALで有効にし、上限を決めて、レイテンシを監視する
- 漏えいと旧版の混入は、評価でゼロを維持する指標とする

### 運用チェックリスト

- チャンクのtenant_idにNOT NULL制約があり、取り込み時に必ず設定される
- 版の切り替えが1トランザクションで行われる
- 有効な版が複数ある文書を定期的に検出している
- 権限変更の反映ジョブが失敗時にリトライされ、遅延が監視されている
- 反復スキャンの設定と、フィルタ後の件数分布を計測している
- 評価データに権限外・旧版・期限切れの質問が含まれている
- 回答の参照元に doc_id と version が表示され、ログに残る
- 退職やロール削除時の動作を、テストで確認している

## まとめ

検索前フィルタの要点は、メタデータを「絞り込みに必要な最小限」に絞ること、0件の失敗に備えてpgvectorの反復スキャンを設定すること、そして緩和再試行をしないことです。権限と鮮度は、品質ではなく安全の問題として扱ってください。評価データで「漏えい0・旧版0」を継続的に確認すれば、運用でもこの設計を保てます。

---
私は「AIチャットボット・社内文書検索（RAG）」をお仕事としてお受けしています。権限・版・有効期間を踏まえた検索前フィルタの設計と評価は、社内文書検索を安全に運用するための中心部分です。
→ [AIチャットボット・社内文書検索（RAG）について](https://shanaiai.com/services/ai-chatbot/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
