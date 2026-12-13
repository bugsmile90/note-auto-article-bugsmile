---
title: 既存WordPressにLLM APIを足すなら、同期呼び出しはやめてジョブ化する：私が先に決める5つの設計
emoji: 🧩
type: tech
topics:
  - wordpress
  - llm
  - php
  - openai
  - security
published: true
published_at: 2026-12-15 09:00
---

稼働中のWordPressにLLM機能を足すときは、API呼び出しをリクエストの中に置かず、ジョブ化して切り離すのが私の結論です。API障害や遅延が、そのまま記事表示や管理画面の停止にならないようにするためです。この記事は、既存サイトにプラグインやテーマ改修で生成AI機能を足そうとしている、PHPが読めるエンジニア向けです。決めておきたい5つの設計判断を、失敗モードとコード付きで整理します。

## なぜ「プラグインでAPIを直接呼ぶ」と本番で詰まるのか

最短の実装は、保存ボタンやショートコードの処理中に `wp_remote_post()` でLLM APIを呼び、返ってきた文章をそのまま出す形です。開発環境ではよく動きます。

本番では、次のような壊れ方をします。

- LLMの応答は数秒から数十秒かかることがあり、PHPのワーカーがその間ずっと塞がる
- 同時アクセスが増えると、ワーカーが尽きて無関係なページまで遅くなる
- APIが429や5xxを返すと、画面がエラーになるか白くなる
- 管理画面の保存処理の中で呼ぶと、保存が終わらず二重送信が起きる
- 再試行を雑に入れると、同じ課金が何度も発生する

WordPressのHTTP APIは、既定のタイムアウトが短く設計されています。[Delicious Brainsの解説](https://deliciousbrains.com/reliable-remote-requests-http-api/)では、リモートリクエストの既定タイムアウトは5秒とされています。LLMの生成にはこの値では足りないことが多く、単純に延ばすとワーカーを塞ぐ時間も延びます。

ここに「待たせる・延ばす」で対処すると、問題が移るだけです。そこで次の5つを、実装の前に決めます。

## 判断1：APIキーはDBやフロントに置かず、wp-configと権限で守る

私なら、APIキーは `wp-config.php` の定数か、サーバーの環境変数から読み込みます。設定画面の入力欄に保存する方式は避けます。

理由は3つあります。

- `wp_options` に入れると、DBダンプやバックアッププラグインを通じて漏れる
- 管理者権限を持つ全員が閲覧できてしまう
- フロントのJavaScriptに渡すと、ブラウザの開発者ツールで丸見えになる

```php:wp-config.php
// 値は環境変数から読む。ソースに直書きしない
define( 'LLM_API_KEY', getenv( 'LLM_API_KEY' ) );
define( 'LLM_API_URL', getenv( 'LLM_API_URL' ) );
define( 'LLM_MODEL', 'your-model-name' );
// 月間トークン上限（判断4で使う）
define( 'LLM_MONTHLY_TOKEN_LIMIT', 2000000 );
```

`wp-config.php` はWebルートの外か、Webから読めない設定にしておきます。リポジトリにコミットしないことも前提です。

権限も絞ります。LLMを呼ぶ処理は、ブラウザから直接APIへ飛ばさず、必ずサーバー側のエンドポイントを経由させます。そのエンドポイントでは `current_user_can()` とnonceを確認します。

```php:llm-endpoint.php
add_action( 'rest_api_init', function () {
	register_rest_route( 'llm/v1', '/summarize/(?P<id>\d+)', [
		'methods'             => 'POST',
		'callback'            => 'llm_rest_enqueue',
		'permission_callback' => function ( WP_REST_Request $req ) {
			return current_user_can( 'edit_post', (int) $req['id'] );
		},
	] );
} );
```

`permission_callback` を省くと、未認証でも叩ける口になります。これは課金に直結するので、最初に塞ぎます。キーを入れ替えられるよう、キー名は1か所にまとめておくと、漏えい時の差し替えも早くなります。

## 判断2：リクエスト内で待たず、キュー（バックグラウンドジョブ）に逃がす

リクエスト内ではジョブを登録して、すぐ返します。実際のAPI呼び出しは別プロセスのワーカーに任せます。

WordPress標準のWP-Cronでも、小規模なら動きます。ジョブ数が多いなら、一般にAction Schedulerのようなキューライブラリが向いています。ここでは依存を増やさないよう、標準機能で書きます。

状態は投稿メタに持たせます。`queued`、`running`、`done`、`failed` の4つです。

```php:llm-queue.php
function llm_rest_enqueue( WP_REST_Request $req ) {
	$post_id = (int) $req['id'];

	$ok = llm_budget_ok( get_current_user_id() );
	if ( is_wp_error( $ok ) ) {
		return new WP_REST_Response( [ 'status' => 'rejected', 'reason' => $ok->get_error_code() ], 429 );
	}

	// 二重登録を防ぐ
	$status = get_post_meta( $post_id, '_llm_status', true );
	if ( in_array( $status, [ 'queued', 'running' ], true ) ) {
		return new WP_REST_Response( [ 'status' => $status ], 202 );
	}

	update_post_meta( $post_id, '_llm_status', 'queued' );
	update_post_meta( $post_id, '_llm_attempts', 0 );
	wp_schedule_single_event( time(), 'llm_run_job', [ $post_id, 1 ] );
	spawn_cron();

	return new WP_REST_Response( [ 'status' => 'queued' ], 202 );
}
```

ポイントは次のとおりです。

- 返すのは `202 Accepted` で、結果は待たない
- `spawn_cron()` で、次のアクセスを待たずにcronを起動する
- すでに処理中なら、新しいジョブを積まない

画面側は、投稿メタの状態を見て出し分けます。`done` なら結果を表示し、それ以外はAIなしの通常表示にします。管理画面なら、数秒おきに状態を返すRESTエンドポイントをポーリングします。

運用ではWP-Cronの癖に注意します。WP-Cronはアクセスをきっかけに動くため、アクセスの少ないサイトでは実行が遅れます。サーバーのcronから `wp cron event run --due-now` を定期実行し、`DISABLE_WP_CRON` でアクセス起動を切る構成が、本番では安定します。

## 判断3：タイムアウト・再試行・失敗時の表示を先に決める

ワーカー側で、失敗を3種類に分けて扱います。

- 再試行してよいもの：通信エラー、429、5xx
- 再試行しないもの：400台のうち認証エラーや入力不正
- 上限に達したもの：`failed` にして、人の目に触れる場所へ出す

```php:llm-worker.php
add_action( 'llm_run_job', 'llm_run_job', 10, 2 );

function llm_run_job( int $post_id, int $attempt ): void {
	update_post_meta( $post_id, '_llm_status', 'running' );
	update_post_meta( $post_id, '_llm_attempts', $attempt );

	$prompt  = (string) get_post_meta( $post_id, '_llm_prompt', true );
	$started = microtime( true );

	// OpenAI互換のチャット形式を仮定。プロバイダに合わせて変更する
	$res = wp_remote_post( LLM_API_URL, [
		'timeout' => 60,
		'headers' => [
			'Authorization' => 'Bearer ' . LLM_API_KEY,
			'Content-Type'  => 'application/json',
		],
		'body'    => wp_json_encode( [
			'model'    => LLM_MODEL,
			'messages' => [ [ 'role' => 'user', 'content' => $prompt ] ],
		] ),
	] );

	$latency = (int) ( ( microtime( true ) - $started ) * 1000 );

	if ( is_wp_error( $res ) ) {
		llm_fail_or_retry( $post_id, $attempt, 'network', null, $latency );
		return;
	}

	$code = (int) wp_remote_retrieve_response_code( $res );
	if ( 200 === $code ) {
		$data = json_decode( wp_remote_retrieve_body( $res ), true );
		$text = $data['choices'][0]['message']['content'] ?? '';
		$used = (int) ( $data['usage']['total_tokens'] ?? 0 );
		llm_add_usage( $used );
		update_post_meta( $post_id, '_llm_result', wp_kses_post( $text ) );
		update_post_meta( $post_id, '_llm_status', 'done' );
		llm_log( $post_id, 'ok', $code, $attempt, $latency, $used );
		return;
	}

	$retryable = ( 429 === $code || $code >= 500 );
	$after     = (int) wp_remote_retrieve_header( $res, 'retry-after' );
	llm_fail_or_retry( $post_id, $attempt, $retryable ? 'retryable' : 'fatal', $code, $latency, $after );
}

function llm_fail_or_retry( int $post_id, int $attempt, string $kind, ?int $code, int $latency, int $after = 0 ): void {
	llm_log( $post_id, $kind, $code, $attempt, $latency, 0 );

	if ( 'fatal' !== $kind && $attempt < 3 ) {
		$delay = max( $after, 60 * ( 2 ** ( $attempt - 1 ) ) ); // 60秒、120秒
		update_post_meta( $post_id, '_llm_status', 'queued' );
		// 引数に試行回数を含めて、同一イベントとして無視されるのを避ける
		wp_schedule_single_event( time() + $delay, 'llm_run_job', [ $post_id, $attempt + 1 ] );
		return;
	}
	update_post_meta( $post_id, '_llm_status', 'failed' );
}
```

見てほしい点を挙げます。

- `timeout` は60秒である。ワーカーは画面と無関係なので、ここは長く取れる
- 待ち時間は指数的に延ばし、`Retry-After` ヘッダがあればそれを優先する
- 一般にWP-Cronは、同じフック名と同じ引数のイベントを短時間に重ねて登録すると、後のものを無視する。そのため引数に試行回数を入れている
- 結果は `wp_kses_post()` を通してから保存する。LLMの出力は信用しない入力として扱う

失敗時の表示は、実装前に仕様として決めます。私なら、次のようにします。

- 一般ユーザーの画面では、AIの要素を黙って出さず、既存の表示にフォールバックする
- 管理画面では「生成に失敗しました。時間をおいて再実行できます」と出し、手動の再実行ボタンを置く
- 失敗の理由をそのままAPIの生エラーで見せない

## 判断4：月額上限とレート制限をWordPress側にも持つ

プロバイダ側にも支出上限を設定できることが多いです。ただ、それだけに頼らず、WordPress側にも止める仕組みを持ちます。理由は、バグや悪用でループしたときに、サイト単位で即座に止められるからです。

```php:llm-budget.php
function llm_usage_key(): string {
	return 'llm_usage_' . wp_date( 'Ym' );
}

function llm_add_usage( int $tokens ): void {
	global $wpdb;
	$key = llm_usage_key();
	add_option( $key, 0, '', 'no' );
	// 読み書きの競合を避けるため、DB側で加算する
	$wpdb->query( $wpdb->prepare(
		"UPDATE {$wpdb->options} SET option_value = option_value + %d WHERE option_name = %s",
		$tokens,
		$key
	) );
	wp_cache_delete( $key, 'options' );
}

function llm_budget_ok( int $user_id ) {
	if ( (int) get_option( llm_usage_key(), 0 ) >= LLM_MONTHLY_TOKEN_LIMIT ) {
		return new WP_Error( 'monthly_limit' );
	}
	$rl = 'llm_rl_' . $user_id;
	$n  = (int) get_transient( $rl );
	if ( $n >= 10 ) { // 1ユーザー、1時間あたり10回まで
		return new WP_Error( 'rate_limited' );
	}
	set_transient( $rl, $n + 1, HOUR_IN_SECONDS );
	return true;
}
```

ここでの設計の考え方は次のとおりです。

- 上限は金額ではなく、トークン数で持つと実装が簡単である。金額換算は単価表で別に行う
- 上限は月初にリセットされるよう、キーに年月を入れる
- ユーザー単位の回数制限も重ねる。1人の連打が全体の枠を食わないようにするためである
- 上限の近くに達したら、管理者へ通知する。通知の仕組みは `wp_mail()` で十分である

上限に達したときの挙動も決めておきます。私なら、新規ジョブの受付だけ止め、すでに表示済みの結果は出し続けます。

なお、上のレート制限は簡易版です。`get_transient` と `set_transient` の間は原子的ではありません。厳密にしたいなら、オブジェクトキャッシュのincrementや専用テーブルを使います。

## 判断5：ログに入れるもの・入れないもの（個人情報と入力文）

デバッグのために、プロンプトと応答の全文をログへ出したくなります。私なら、既定ではやりません。入力文には、問い合わせ内容や会員情報など、個人情報が混ざりうるためです。

入れるものは、運用判断に必要な最小限にします。

- ジョブID（投稿ID）、試行回数、結果の種別
- HTTPステータス、所要時間、消費トークン数
- 入力文のハッシュや文字数（重複検知や傾向把握のため）

入れないものは次のとおりです。

- プロンプトと応答の本文
- APIキーやAuthorizationヘッダ
- ユーザーのメールアドレスや氏名

```php:llm-log.php
function llm_log( int $post_id, string $result, ?int $code, int $attempt, int $latency, int $tokens ): void {
	$prompt = (string) get_post_meta( $post_id, '_llm_prompt', true );
	$line   = wp_json_encode( [
		'ts'       => gmdate( 'c' ),
		'post'     => $post_id,
		'result'   => $result,
		'http'     => $code,
		'attempt'  => $attempt,
		'ms'       => $latency,
		'tokens'   => $tokens,
		'prompt_h' => substr( hash( 'sha256', $prompt ), 0, 12 ),
		'prompt_n' => mb_strlen( $prompt ),
	] );
	error_log( $line . "\n", 3, WP_CONTENT_DIR . '/uploads/llm-private/llm.log' );
}
```

ログの置き場所にも注意します。`uploads` 配下はWebから読める設定のことが多いです。専用ディレクトリをWebから遮断するか、Webルートの外に出します。保管期間も決め、古いログはローテーションで消します。

そもそも、個人情報を含む入力をLLMに送ってよいかは、別の判断が必要です。送信先の規約や社内ルール、契約を確認します。個別の法的判断が要る場合は、専門家に確認してください。

## 公開前チェックリストと、相談するときに用意したい情報

### 公開前チェックリスト

- APIキーは `wp-config.php` か環境変数にあり、DB、リポジトリ、フロントのどこにもない
- REST経由の入口に `permission_callback` とnonce確認がある
- リクエスト内でLLM APIを待っていない
- ジョブの状態が `queued`、`running`、`done`、`failed` で追える
- 再試行の対象と上限回数が決まっている
- 失敗時のフォールバック表示が、一般ユーザー向けと管理者向けで定義されている
- 月間トークン上限とユーザー単位の回数制限が、WordPress側にある
- サーバーcronでWP-Cronを動かす構成が検討されている
- ログに本文とキーが入っていない
- ログの置き場所がWebから読めず、保管期間が決まっている
- 本番と同じ構成のステージングで、APIを故意に失敗させて動作を見た

### 相談するときに用意したい情報

実装を外部に相談するなら、次の情報があると話が早く進みます。

- WordPressとPHPのバージョン、使用中のテーマとキャッシュ系プラグイン
- ホスティングの種類（共用、VPS、マネージドなど）と、cronを設定できるか
- やりたい機能の入出力（何を入れて、何を出し、どこに表示するか）
- 想定の利用回数（1日あたり）と、許容できる月額コスト
- 入力に含まれうる個人情報の有無と、社内の取り扱いルール
- 失敗したときに許容できる状態（空表示でよいか、再実行が必要か）

## まとめ

稼働中のWordPressにLLMを足すときは、機能そのものより「壊れ方」を先に設計します。要点は5つです。キーは `wp-config.php` に置き、呼び出しはジョブ化し、失敗の扱いを先に決めます。さらに、コストはWordPress側でも止め、ログには本文を残しません。この順で決めておけば、APIが遅くても落ちても、サイト本体は通常どおり動き続けます。

---
私は「生成AI・ChatGPT業務アプリ開発」をお仕事としてお受けしています。既存WordPressへのLLM機能追加では、キー管理・ジョブ化・コスト上限・ログ設計といった今回の判断を、サイトの構成に合わせて実装まで落とし込めます。
→ [生成AI・ChatGPT業務アプリ開発について](https://shanaiai.com/services/ai-apps/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
