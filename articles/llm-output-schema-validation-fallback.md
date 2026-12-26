---
title: LLMの出力を業務処理に直接渡すのはやめる：スキーマ検証と失敗時の3段構えを私ならこう置く
emoji: 🧱
type: tech
topics:
  - llm
  - python
  - pydantic
  - ai
published: true
published_at: 2026-12-29 09:00
---

LLMにJSONを返させて、そのまま請求・登録・通知の処理に渡す設計は、形式が合っていても中身で壊れます。私なら、検証を「構文」「業務ルール」の2層に分け、NGのときは「再試行→縮退→人への差し戻し」の3段で受け止めます。再試行の回数と費用の上限も、実装の前に決めます。LLM出力を業務システムにつなぐ実装者・設計者向けの記事です。

## 「JSONで返させたから安全」が崩れる4つの失敗モード

[OpenAIのStructured Outputsのガイド](https://platform.openai.com/docs/guides/structured-outputs)には、JSONモードとStructured Outputsはどちらも有効なJSONを返すが、スキーマへの適合を保証するのはStructured Outputsだけだとあります。つまり、スキーマ制約付きの出力を使えば「型と必須キーは揃う」ところまでは機械的に守れます。

ただし、守られるのは形です。業務処理が困るのは次のような中身の崩れです。

### 1. 型は合っているが値が業務的にあり得ない

数量が `-3`、日付が3年前、金額が桁違いに大きい、などです。整数型であることと、整数として妥当であることは別の話です。

### 2. 項目間の整合が取れていない

明細の合計と `total` が一致しない、期間の開始日が終了日より後、といったケースです。各項目は単体では正しく見えるため、型検証では通ります。

### 3. 実在しない参照を作る

`customer_id` の形式は正しいのに、マスタに存在しないIDを返すことがあります。LLMは「それらしい値」を生成できてしまうためです。

### 4. 出力が途中で切れる、または拒否される

出力上限で途切れたJSON、モデルによる拒否応答、空の配列などです。拒否応答はスキーマに沿うとは限らないため、パースの前に確認する必要があります。ここは使うAPIの仕様をその都度確認してください。

この4つのうち、スキーマ強制で減らせるのは主に「形」に関わる部分だけです。残りは自分で検証コードを書くしかありません。

## 構文の正しさと業務上の正しさは別の検証にする

私なら検証を2層に分けます。

- 第1層（構文・型）：JSONとしてパースでき、型・必須項目・列挙値・範囲が合っているか。Pydanticなどのスキーマで宣言的に書く。
- 第2層（業務ルール）：項目間の整合、マスタ照合、権限、重複登録の有無。DBや既存ロジックを参照するので、スキーマとは別の関数に置く。

分ける理由は、失敗の原因と対処が違うからです。第1層の失敗は、モデルに直させれば治ることが多いです。第2層のうちマスタ照合の失敗は、モデルに聞き直しても治らず、人の判断が必要になることがあります。層を分けておくと、ログ上でも「どちらで落ちたか」が区別できます。

もう一つの原則は、LLMの出力を「入力データ」として扱うことです。外部のユーザー入力と同じく、信頼せずに検証してから使います。特にマルチテナントでは、LLMが返したIDで他社のデータを引かないよう、テナントIDは出力ではなくセッション側から取るべきです。私は中堅IT企業向けのマルチテナントSaaS開発で、LLM連携とあわせてログ管理やエラー監視、評価用データセットでの品質検証を整備しました。出力を「信用せずに記録して測る」という考え方は、その経験に沿っています。

## 検証NGのときの3段構え：再試行・縮退・人への差し戻し

検証に落ちたとき、例外を投げて終わりにするのは避けたいところです。私なら次の3段を用意します。

### 第1段：再試行（フィードバック付き）

検証エラーのメッセージを短くしてモデルに返し、もう一度生成させます。「合計が明細と一致しません」のように、何が悪いかを具体的に伝えるのがコツです。同じプロンプトをそのまま再送しても、同じ失敗を繰り返しやすくなります。

### 第2段：縮退

再試行でも通らないとき、処理全体を止めずに、機能を落として進められる部分を探します。たとえば次のような形です。

- 確信が持てる項目だけを下書きとして保存し、残りは空欄にする
- LLMを使わないルールベースの抽出に切り替える
- 自動実行をやめて「提案」として画面に出すだけにする

重要なのは、副作用のある処理（請求の確定、外部への通知）を縮退の対象にしないことです。縮退は、あくまで取り返しのつく範囲で行います。

### 第3段：人への差し戻し

縮退でも足りないものは、レビュー待ちのキューに入れます。そのとき、元の入力、モデルの生出力、検証エラーを一緒に渡します。担当者が「なぜ止まったか」を調べ直さずに済むからです。人が直した結果は、評価用データとして貯めておくと後で役に立ちます。

## 再試行の回数と費用の上限を先に決める

再試行は、無制限にしてはいけません。失敗する入力は、何回やっても失敗することが多いからです。私なら実装前に次の3つを数値で決めます。

- 1リクエストあたりの最大試行回数：まず2〜3回から始め、ログを見て調整する。
- 1リクエストあたりのトークン・費用の上限：再試行のたびに入力が長くなるので、累積で見る。
- 全体のタイムアウト：同期APIなら、ユーザーを待たせられる時間から逆算する。

上限に達したら、迷わず第2段・第3段に進みます。「もう一回だけ」を許すと、障害時に費用とレイテンシが一気に膨らみます。

また、再試行に値するエラーと、しないエラーも分けます。JSONの欠損や型違いは再試行向きです。マスタにないIDや権限エラーは、聞き直しても治りにくいので、早めに差し戻します。

## 最小のスキーマ検証コード（Pydantic）

Pydantic v2を前提にした例です。請求の下書きをLLMが返す想定で、第1層をスキーマ、第2層を別関数に置いています。LLM呼び出しは関数として外から渡します。

```python:invoice_guard.py
import logging
from datetime import date, timedelta
from decimal import Decimal
from typing import Callable, Literal

from pydantic import BaseModel, Field, ValidationError, model_validator

logger = logging.getLogger("llm_guard")


class BusinessRuleError(ValueError):
    pass


class InvoiceLine(BaseModel):
    description: str = Field(min_length=1)
    quantity: int = Field(gt=0, le=10_000)
    unit_price: Decimal = Field(ge=0)


class InvoiceDraft(BaseModel):
    customer_id: str = Field(pattern=r"^C\d{6}$")
    issue_date: date
    currency: Literal["JPY"]
    lines: list[InvoiceLine] = Field(min_length=1)
    total: Decimal = Field(ge=0)

    @model_validator(mode="after")
    def total_matches_lines(self):
        expected = sum(l.quantity * l.unit_price for l in self.lines)
        if self.total != expected:
            raise ValueError(
                f"total={self.total} が明細合計={expected} と一致しません"
            )
        return self


def check_business_rules(draft: InvoiceDraft, known_customers: set[str]) -> None:
    if draft.customer_id not in known_customers:
        raise BusinessRuleError("customer_id がマスタに存在しません")
    if abs(draft.issue_date - date.today()) > timedelta(days=62):
        raise BusinessRuleError("issue_date が現在から離れすぎています")


def run_guarded(
    call_llm: Callable[[str | None], str],
    known_customers: set[str],
    max_attempts: int = 2,
) -> tuple[str, InvoiceDraft | None]:
    feedback: str | None = None
    for attempt in range(1, max_attempts + 1):
        raw = call_llm(feedback)
        try:
            draft = InvoiceDraft.model_validate_json(raw)
            check_business_rules(draft, known_customers)
            return "ok", draft
        except BusinessRuleError as e:
            logger.warning("rule_ng attempt=%d reason=%s", attempt, e)
            return "review", None  # 聞き直しても治らないので即差し戻し
        except ValidationError as e:
            logger.warning("schema_ng attempt=%d errors=%s", attempt, e.error_count())
            feedback = str(e)[:500]  # 長すぎるエラーは切り詰める
    return "review", None
```

ポイントを説明します。

- `model_validate_json` は、JSON文字列のパースと検証を一度に行う。不正なJSONも `ValidationError` になるので、例外処理を一本化できる。
- `total_matches_lines` は、項目間の整合を見る第1層の検証である。項目をまたぐので `model_validator` に置いた。金額は `float` ではなく `Decimal` にして、丸め誤差を避けている。
- `check_business_rules` は、マスタ照合のように外部状態に依存する第2層である。スキーマには入れない。
- `BusinessRuleError` は再試行せず、すぐ差し戻す。`ValidationError` だけを、エラー文を添えて再試行する。
- 戻り値の `"review"` を受けた呼び出し側が、キュー投入や縮退を担当する。このコードには含めていない。

実際には、モデル側のスキーマ強制と併用するのが前提です。ただしそれがあっても、`model_validate_json` での再検証は残します。モデルやAPIの仕様が変わったときの保険になるためです。

## ログに残すもの：失敗率を運用指標にする

検証は通すだけでなく、落ちた事実を測るために使います。私なら1リクエストごとに次を構造化ログで残します。

- リクエストID、テナントID、使用モデル名、プロンプトのバージョン
- 試行回数と、各試行の結果（ok / schema_ng / rule_ng）
- 検証エラーの種別（どのフィールドで落ちたか）
- 入力・出力のトークン数と、累積の費用
- 最終的な行き先（自動処理 / 縮退 / 差し戻し）

これらから、次の運用指標を出します。

- 初回成功率：再試行なしで通った割合
- 最終的な差し戻し率：人手が発生した割合
- フィールド別の失敗数：どの項目が壊れやすいか

初回成功率が急に下がったら、モデルの更新やプロンプト変更、入力の傾向変化を疑います。差し戻し率には、事前にアラートの閾値を決めておきます。生出力をそのまま保存するときは、個人情報の扱いと保持期間も合わせて決めてください。

## 本番投入前のチェックリスト

- スキーマ強制と、アプリ側の再検証の両方を入れているか
- 構文検証と業務ルール検証が別の層になっているか
- マスタ照合・権限・テナントの判定を、LLM出力ではなくサーバー側の情報で行っているか
- 再試行の最大回数、費用上限、タイムアウトを数値で決めたか
- 再試行しないエラーを定義したか
- 拒否応答と、途中で切れた出力を、パース前に扱えるか
- 副作用のある処理は、検証を通過した後にだけ実行されるか
- 同じ入力で二重に実行されないよう、冪等性を確保したか
- 差し戻しキューに、入力・生出力・エラーを一緒に渡せているか
- 初回成功率と差し戻し率を見るダッシュボードとアラートがあるか
- 代表的な失敗例を含む評価用データで、検証コードを回帰テストしているか

## まとめ

「JSONで返させたから安全」というのは、形についてしか言えません。中身の崩れは、構文・型の検証と業務ルールの検証を分けて、別々に受け止めます。落ちたときは、再試行・縮退・人への差し戻しの順に落とし、再試行の回数と費用は先に上限を決めます。そして、失敗率を運用指標として測り続けます。これが、LLMの出力を業務処理につなぐときに私が最初に決めることです。

---

私は「生成AI・ChatGPT業務アプリ開発」をお仕事としてお受けしています。LLMの出力を業務処理につなぐ検証・再試行・差し戻しの設計は、業務アプリを安定して運用するための要になる部分です。
→ [生成AI・ChatGPT業務アプリ開発について](https://shanaiai.com/services/ai-apps/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
