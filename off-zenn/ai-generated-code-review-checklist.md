---
title: AIが書いたコードのレビューで私が必ず見る5点：「読んで責任を持つ」ための実務チェックリスト
emoji: 🔍
type: tech
topics:
  - ai
  - codereview
  - security
  - testing
published: true
published_at: 2027-01-04 09:00
---

## 結論

AIが書いたコードのレビューでは、次の5点を必ず見ます。

- 認可とテナント境界
- 入力検証とLLM出力の扱い
- エラー処理・リトライ・ログ
- 依存ライブラリ
- テスト

どれも、動作確認では見つからない項目です。AI生成コードは構文も型もきれいで、デモも通ります。ただし「誰がこの挙動に責任を持つのか」が曖昧なまま本番に入りやすいです。

この記事は、AIコーディング支援を使うチームのレビュアーやテックリード向けです。判断基準、失敗パターン、短い設定例、PRテンプレートをまとめました。

## AIが書いたコードのレビューで起きやすい失敗：動くが責任者がいない

人間が書いたコードには、書いた人の意図が残っています。「なぜこの条件なのか」を聞けば答えが返ってきます。AIが生成したコードは、プロンプトの文脈では正しく見えても、システム全体の不変条件を知らずに書かれています。

私がレビューで意識しているのは、次の原則です。

- 動くことは、レビューの出発点にすぎない
- 各行に「この挙動を説明できる人間」がいなければ、マージしない
- 説明できる人とは、PRを出した本人である

「AIが書いたので分かりません」は、レビューの差し戻し理由になります。読んで責任を持つのは、出した人とレビュアーです。

典型的な失敗パターンは3つあります。

- 正常系だけが丁寧で、権限・異常系・境界値が抜けている
- 一般的なチュートリアル風の実装で、自社の前提（マルチテナント、監査ログ）が無視されている
- もっともらしいが存在しないAPIや古い書き方を使っている

以降の5点は、この3つを潰す順番で並べています。

## 認可とテナント境界：一番先に見る場所

最初に見るのは認可です。理由は、ここを間違えると被害が最大になり、機能テストでは気づけないからです。

私は中堅IT企業向けのマルチテナントSaaS開発で、テックリードとしてAPI・DB設計とコードレビューを担当しました。企業単位のデータ分離とロール別権限を実装した案件です。私なら、テナント境界は個々のクエリに書くだけでは漏れると考えます。AI生成コードなら、なおさら漏れると考えます。

### 見るポイント

- 認証（誰か）と認可（何をしてよいか）が分かれているか
- リソースIDをパスで受け取るエンドポイントで、所有者・テナントを検証しているか
- 一覧・検索・集計・エクスポートなど、副次的な経路にも同じ条件があるか
- `tenant_id` をリクエストボディやクエリから受け取っていないか

AIは「IDで取得する」コードをよく書きます。次のコードは、指摘すべき典型例です。

```python:app/routes/documents.py
# 悪い例: ログインさえしていれば他社の文書も取れる
@router.get("/documents/{doc_id}")
def get_document(doc_id: int, user=Depends(current_user), db: Session = Depends(get_db)):
    return db.execute(
        text("SELECT id, title, body FROM documents WHERE id = :id"),
        {"id": doc_id},
    ).mappings().first()
```

認証は通っていますが、テナント条件がありません。修正版は次のとおりです。

```python:app/routes/documents.py
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import text
from sqlalchemy.orm import Session

router = APIRouter()

@router.get("/documents/{doc_id}")
def get_document(
    doc_id: int,
    user=Depends(current_user),   # トークンから得たユーザー（テナントIDを含む）
    db: Session = Depends(get_db),
):
    row = db.execute(
        text(
            "SELECT id, title, body FROM documents "
            "WHERE id = :id AND tenant_id = :tenant_id"
        ),
        {"id": doc_id, "tenant_id": user.tenant_id},  # サーバー側の値だけを使う
    ).mappings().first()
    if row is None:
        raise HTTPException(status_code=404)  # 他社分も「存在しない」扱いにする
    return row
```

ポイントは2つです。テナントIDは必ず認証済みの主体から取ります。他社のデータは403ではなく404にして、存在自体を漏らしません。

### 二重の防御を持ち込む

アプリ側の条件だけに頼ると、1箇所の書き忘れが事故になります。PostgreSQLを使うなら、行レベルセキュリティ（RLS）を併用する案を私は検討します。

```sql:db/policies.sql
ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;  -- テーブル所有者にも適用

CREATE POLICY tenant_isolation ON documents
  USING (tenant_id = current_setting('app.tenant_id')::int);
```

リクエストごとに `SET LOCAL app.tenant_id = ...` をトランザクション内で設定します。アプリ用のDBロールは、所有者やスーパーユーザーにしないでください。`FORCE` を付けても、スーパーユーザーと `BYPASSRLS` 属性を持つロールはポリシーを迂回します。

## 入力検証とLLM出力の扱い：信用しない境界を決める

次に、どこからが「信用できないデータ」かを決めます。AI生成コードは、この線引きを勝手にしてしまいます。

### 外部入力は型と範囲で止める

AIは入力を `dict` のまま受けて、そのまま使うコードを書きがちです。私はリクエストを必ずスキーマで受けるよう求めます。検証項目は型だけではありません。文字数、範囲、列挙値、件数上限まで含めます。SQLは常にバインド変数にし、文字列連結は差し戻します。

### LLMの出力も外部入力として扱う

LLMを組み込んだシステムでは、モデルの出力が次の処理の入力になります。ツール呼び出しの引数、生成されたSQL、表示用HTMLなどです。私の基準は「LLM出力は、ユーザー入力と同じ信頼レベル」です。

```python:app/agent/actions.py
from typing import Literal
from pydantic import BaseModel, Field, ValidationError

class Action(BaseModel):
    kind: Literal["reply", "escalate"]      # 許可する操作だけを列挙
    ticket_id: int
    message: str = Field(max_length=2000)

def parse_action(raw: str) -> Action | None:
    try:
        return Action.model_validate_json(raw)
    except ValidationError:
        return None                          # 失敗は呼び出し側で明示的に扱う
```

これは第一段階にすぎません。スキーマに合っていても、`ticket_id` が別テナントのものかもしれません。パース後に、先ほどの認可チェックを必ず通します。

```python:app/agent/run.py
action = parse_action(llm_output)
if action is None:
    return fallback_response()               # 再試行か人間への引き継ぎ
ticket = repo.get_ticket(action.ticket_id, tenant_id=user.tenant_id)
if ticket is None:
    log.warning("action rejected: ticket not in tenant")
    return fallback_response()
```

レビューでは、次の点を確認します。

- LLMに与えるツールは最小権限か（読み取り専用で足りるのに更新権限がないか）
- LLM出力を `eval`、シェル、生SQL、`dangerouslySetInnerHTML` に渡していないか
- 破壊的操作の前に、人間の承認か上限値があるか

## エラー処理・リトライ・ログ：静かに壊れる箇所

AI生成コードで私が最も警戒するのは、`except Exception: pass` や、失敗を握りつぶして空の結果を返す実装です。テストは通り、本番で静かにデータが欠けます。

### 見るポイント

- 例外を握りつぶしていないか（捕捉するなら、握る理由がコメントか設計にあるか）
- 外部呼び出しにタイムアウトがあるか（未指定のまま待ち続けないか）
- リトライは回数・間隔・対象エラーが限定されているか
- リトライ対象の処理は冪等か（二重課金や二重送信にならないか）
- ログに個人情報、トークン、プロンプト全文が出ていないか

次は、私が「最低限これなら通す」と考える形です。

```python:app/clients/external.py
import logging
import time
import httpx

log = logging.getLogger(__name__)

def fetch_json(url: str, retries: int = 3) -> dict:
    for attempt in range(1, retries + 1):
        try:
            r = httpx.get(url, timeout=5.0)          # タイムアウトは必須
            r.raise_for_status()
            return r.json()
        except httpx.HTTPStatusError as e:
            if e.response.status_code < 500:
                raise                                 # 4xxは再試行しても直らない
            log.warning("upstream 5xx attempt=%d", attempt)
        except (httpx.TimeoutException, httpx.TransportError):
            log.warning("upstream network error attempt=%d", attempt)
        if attempt == retries:
            raise RuntimeError("upstream unavailable")
        time.sleep(2 ** attempt)                      # 指数バックオフ
```

この例の要点は、4xxを再試行しないこと、最後は必ず例外で終わること、ログにURLやレスポンス本文を出さないことです。

ログについては、調査できる粒度と、漏らさない粒度の両立が要ります。リクエストID、テナントID、処理結果は残します。本文やトークンは残しません。AIは、デバッグ用に `print(request.headers)` のようなコードを入れることがあります。これもレビューで拾います。

## 依存ライブラリとテスト：存在しないAPIと薄いテストを見抜く

### 依存ライブラリ

AIは、存在しない関数や引数、廃止された書き方をもっともらしく書くことがあります。一般に、実在しないパッケージ名が提案されると、同名の悪意あるパッケージを登録されるリスクも指摘されています。私は次の手順で確認します。

- 追加された依存は、名前のタイプミスに見える綴りも含めて、公式の配布ページとリポジトリで実在と保守状況を確認する
- 使われているAPIは、導入しているバージョンの公式ドキュメントで確認する
- ロックファイルがコミットされ、バージョンが固定されているか見る
- 標準ライブラリや既存の依存で足りるのに、新規依存を増やしていないか見る
- 脆弱性スキャン（たとえば Python なら `pip-audit`）をCIに入れる

導入済みの版を確かめるコマンドは、次のとおりです。

```bash
python -c "import importlib.metadata as m; print(m.version('pydantic'))"
pip-audit -r requirements.txt
```

「このコードはどの版を前提にしているか」をPRの説明に書かせるのも有効です。

### テスト

AI生成のテストは、実装をなぞるだけになりがちです。正常系が1本あり、モックだらけで、何も守っていないことがあります。私は、テストが次の問いに答えているか見ます。

- 実装を壊したら、テストは落ちるか（条件を消して試す）
- 異常系、境界値、権限違反を含むか
- モックが本物の挙動を隠していないか（特にDBと認可）

認可の回帰テストは、特に価値があります。

```python:tests/test_tenant_isolation.py
def test_other_tenant_document_returns_404(client, make_user, make_document):
    user_a = make_user(tenant="A")
    doc_b = make_document(tenant="B")

    res = client.get(f"/documents/{doc_b.id}", headers=user_a.auth_headers)

    assert res.status_code == 404   # 403や200ではなく404であること
```

`make_user` と `make_document` は、テスト用ファクトリを想定しています。このテストを追加してから、先ほどの悪い例に戻すと落ちます。この「わざと壊して落ちるか確認する」作業を、私は省きません。

## 私が本番で採るレビュー運用とPRテンプレート

ここまでの5点を、個人の注意力に頼らない形にします。私なら次の運用にします。

- PR作成者が、AI生成部分を含めて全行を説明できる状態で出す
- 認可、入力、外部通信、依存追加のいずれかに触れるPRは、セキュリティ観点のレビュアーを必ず付ける
- 5点の確認はCIで自動化できる部分（型、lint、依存スキャン、テスト）と、人が見る部分に分ける
- PRを小さく保つ。AIは大きな差分を簡単に作るので、差分の上限を決める

PRテンプレートの例です。

```markdown:.github/pull_request_template.md
## 変更内容
（何を、なぜ変えたか）

## AI利用
- 使用した範囲: （なし / 一部 / 大部分）
- 生成コードを全行読み、説明できる: はい / いいえ

## 5点チェック
- 認可: 対象リソースのテナント・所有者を検証している（該当なしの場合は理由）
- 入力検証: 外部入力とLLM出力をスキーマで検証している
- エラー処理: 握りつぶしなし、タイムアウトとリトライ条件あり、ログに機密なし
- 依存: 追加ライブラリの実在と保守状況を確認、前提バージョンを記載
- テスト: 異常系と権限違反を含み、実装を壊すと落ちることを確認した

## 影響範囲とロールバック手順
```

私ならチェックボックスの形にせず、各項目に「はい」か「該当なしの理由」を文章で書かせます。形式的にチェックするだけになるのを防ぐためです。

### よくある落とし穴

- 認可を通すために、テストでだけ権限を緩めてしまう
- 「AIがレビューしたから大丈夫」と、人のレビューを省略する
- テンプレートが長すぎて、誰も読まなくなる。5項目に絞るのが現実的である
- 一度の指摘で終わる。再発パターンはプロンプトやリンタールールに反映する

## まとめ

- AI生成コードのレビューでは、動作確認より「説明できる責任者がいるか」を先に見る
- 認可とテナント境界は最優先。アプリ側の条件と、DB側のRLSの二重化を検討する
- LLM出力も外部入力。スキーマ検証の後に、認可を必ず通す
- 握りつぶし、無制限の待機、安易なリトライが、静かな故障の原因
- 依存の実在と、テストが実装を守っているかを確認する

まず、PRテンプレートの5点チェックだけでも、今日のチームに持ち込んでみてください。

---
私は「不具合調査・コードレビュー・セキュリティ診断」をお仕事としてお受けしています。AI生成コードを本番に入れる前の認可・入力検証・依存の確認は、まさにこのコードレビューとセキュリティ診断の対象です。
→ [不具合調査・コードレビュー・セキュリティ診断について](https://shanaiai.com/services/quality/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
