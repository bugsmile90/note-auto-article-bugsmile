---
title: 電話と複数の管理表をやめて、配送状況の確認を約70%短縮した話
emoji: 🚚
type: tech
topics:
  - react
  - nodejs
  - postgresql
  - googlemaps
published: true
published_at: 2026-12-07 09:00
---

配送状況の確認にかかる時間を約70%短縮した、中堅物流会社向け配送・運行管理システムの開発を実録します。電話と複数の管理表に散らばった情報を一つの画面に集めた案件です。同じ状況の現場にいる方が、最初に何を決めるべきか判断できる内容を目指しました。

なお、私が実際に担当した範囲は、この記事で「案件の事実」として書く部分に限ります。コードや設計の細部は、同じ課題に取り組む場合の一例として書きます。

## 始まりの状況：配送状況が電話と管理表に分散していた

案件の概要は次のとおりです。

- 期間：2018年4月〜2019年2月
- 体制：6名（PM1・エンジニア3・物流業務担当2）
- 私の役割：フルスタックエンジニア（画面・API・DB設計、配送情報管理、地図連携、テスト）
- 技術：React、Node.js、Express、PostgreSQL、REST API、Google Maps API

課題は、配送状況が電話や複数の管理表に分散していたことです。そのため、管理者が最新の状況をつかむまでに時間がかかっていました。

この手の問題は、一般に「画面が使いにくい」ではなく「どれが最新か分からない」という形で現れます。管理表が複数あると、更新の早さが表ごとに違います。電話で聞いた内容は、誰かの頭か手元のメモにしか残りません。

したがって、最初に直すべきは画面ではなく、情報の置き場所と更新ルールです。

## 最初に決めたこと：更新される場所を一つにする

私なら、実装に入る前に次の三点を業務担当者と合意します。

- 配送状況の正は、システムのDBだけとする
- 状況を変えられるのは、決めた手段（画面かAPI）だけとする
- 変更は必ず履歴に残し、上書きで消さない

「正を一つにする」とは、既存の管理表を急に全廃することではありません。管理表を読み取り専用にするか、システムから出力する形に寄せるのが現実的です。両方を手で更新する期間が長引くと、二重管理が残ってしまいます。

ここで業務担当者との対話が効きます。ステータスの種類と、その遷移の順序は現場の言葉で決めるべきです。エンジニアだけで決めると、現場の運用と合わなくなります。

## 実装：一覧・担当者別検索・地図表示・ステータス更新・履歴

この案件で実装した機能は、配送状況の一覧、担当者別検索、地図表示、ステータス更新、配送履歴です。以下のコードは、同じ構成を作る場合の最小例です。実際の案件のコードそのものではありません。

### DB設計の考え方

たとえば、配送を `deliveries`、変更履歴を `delivery_events` に分けます。現在の状態は前者に持ち、後者には追記だけを行います。

```sql:schema.sql
CREATE TABLE deliveries (
  id          SERIAL PRIMARY KEY,
  driver_id   INTEGER NOT NULL,
  destination TEXT NOT NULL,
  lat         DOUBLE PRECISION,
  lng         DOUBLE PRECISION,
  status      TEXT NOT NULL DEFAULT 'assigned',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE delivery_events (
  id          SERIAL PRIMARY KEY,
  delivery_id INTEGER NOT NULL REFERENCES deliveries(id),
  from_status TEXT,
  to_status   TEXT NOT NULL,
  actor       TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_deliveries_driver ON deliveries(driver_id);
CREATE INDEX idx_events_delivery ON delivery_events(delivery_id, created_at);
```

担当者別検索を速くするため、`driver_id` に索引を張っています。履歴は配送ごとの時系列で読むので、複合索引にしています。

### 一覧・担当者別検索API

一覧と担当者別検索は、同じエンドポイントのクエリで切り替えると画面側が単純になります。

```javascript:routes/deliveries.js
const express = require("express");
const { Pool } = require("pg");

const pool = new Pool(); // 接続情報は環境変数から読む
const router = express.Router();

router.get("/deliveries", async (req, res, next) => {
  try {
    const { driverId, status } = req.query;
    const where = [];
    const params = [];
    if (driverId) {
      params.push(Number(driverId));
      where.push(`driver_id = $${params.length}`);
    }
    if (status) {
      params.push(status);
      where.push(`status = $${params.length}`);
    }
    const sql =
      "SELECT id, driver_id, destination, lat, lng, status, updated_at " +
      "FROM deliveries " +
      (where.length ? "WHERE " + where.join(" AND ") + " " : "") +
      "ORDER BY updated_at DESC LIMIT 200";
    const { rows } = await pool.query(sql, params);
    res.json(rows);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
```

値は必ずプレースホルダで渡します。文字列連結でSQLに入れると、SQLインジェクションの原因になります。件数の上限は、画面が重くならないようにする保険です。

### ステータス更新と履歴

更新と履歴の追記は、一つのトランザクションにまとめます。片方だけ成功する状態を作らないためです。遷移のルールもここで検査します。

```javascript:routes/status.js
const ALLOWED = {
  assigned: ["picked_up"],
  picked_up: ["in_transit"],
  in_transit: ["delivered", "failed"],
  failed: ["assigned"],
};

router.post("/deliveries/:id/status", express.json(), async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    const { to, actor } = req.body;
    await client.query("BEGIN");
    const cur = await client.query(
      "SELECT status FROM deliveries WHERE id = $1 FOR UPDATE",
      [id]
    );
    if (cur.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "not found" });
    }
    const from = cur.rows[0].status;
    if (!(ALLOWED[from] || []).includes(to)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: `invalid transition ${from} -> ${to}` });
    }
    await client.query(
      "UPDATE deliveries SET status = $1, updated_at = now() WHERE id = $2",
      [to, id]
    );
    await client.query(
      "INSERT INTO delivery_events (delivery_id, from_status, to_status, actor) VALUES ($1, $2, $3, $4)",
      [id, from, to, actor]
    );
    await client.query("COMMIT");
    res.json({ id, status: to });
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    next(e);
  } finally {
    client.release();
  }
});
```

ポイントは `FOR UPDATE` です。同じ配送を二人が同時に更新しても、後から来た側は最新の状態を見て遷移を検査されます。不正な遷移は409で返し、画面側で再読み込みを促します。

### 地図表示

地図は、一覧と同じAPIの結果をそのままマーカーにします。データ取得を一本化しておけば、一覧と地図で表示がずれません。

```javascript:map.js
async function renderMap(el, deliveries) {
  const { Map } = await google.maps.importLibrary("maps");
  const { AdvancedMarkerElement } = await google.maps.importLibrary("marker");
  const map = new Map(el, {
    center: { lat: 35.68, lng: 139.76 },
    zoom: 10,
    mapId: "YOUR_MAP_ID",
  });
  for (const d of deliveries) {
    if (d.lat == null || d.lng == null) continue;
    new AdvancedMarkerElement({
      map,
      position: { lat: d.lat, lng: d.lng },
      title: `${d.destination} (${d.status})`,
    });
  }
}
```

`YOUR_MAP_ID` と読み込み用のAPIキーは自分の環境の値に置き換えてください。キーは公開リポジトリに入れず、利用できるドメインを制限するのが基本です。最新の読み込み方法は、Google Mapsの公式ドキュメントで確認してください。

## API連携で更新と共有をどう回したか

この案件では、API連携によって情報の更新と共有を効率化しました。ここから先は、私なら設計で何に気を付けるかという話です。

- 更新の入口をAPIに集約する。画面もほかのシステムも同じAPIを通せば、検査と履歴が一か所で済む。
- 共有は読み取りAPIで行う。他部署に管理表を配る代わりに、同じ一覧を見てもらう。
- 更新の再送に備える。ネットワークが不安定でも二重更新にならないよう、遷移の検査で弾く設計にする。

たとえば、外部から同じ「配達完了」が二回届いた場合を考えます。上のコードなら、二回目は `delivered` からの遷移になり409で弾かれます。呼び出し側は409を「すでに反映済み」と扱えば、再送を安全に繰り返せます。

画面側の最新化は、まず定期的な再取得で十分です。リアルタイム配信は、運用で必要性が見えてから検討する方が失敗しにくいと私は考えます。

## 結果：配送状況の確認時間を約70%短縮

結果として、配送状況の確認にかかる時間を約70%短縮できました。一つの一覧と地図で確認できる形は、短縮に寄与しうると私なら考えます。

この数字について、ここで言えるのは案件の結果としての約70%だけです。計測の細かな方法は、この記事では述べません。読者が自分の現場で同じ指標を使うなら、改善前の確認時間を先に測っておくことを勧めます。後から比べる基準がないと、効果を説明できません。

## 同じ課題に直面したら最初にやること

私なら、次の順で進めます。

- 情報の流れを書き出す。誰が、いつ、どの手段で配送状況を更新・確認しているかを一枚にする。
- 「最新はどれか」の基準を決める。正の置き場所を一つにする。
- ステータスと遷移を現場の言葉で決める。業務担当者と一緒に確定する。
- 履歴を最初から持つ。後付けは難しく、問い合わせ対応にも効く。
- 改善前の確認時間を測る。効果を数字で示すための基準になる。
- 一覧と担当者別検索から作る。地図やAPI連携は、その後に足せる。

### つまずきやすい点

- 管理表を残したまま二重更新になる。期限を決めて読み取り専用にする。
- ステータスを増やしすぎる。現場が使い分けられる数に絞る。
- 位置情報が空のデータを想定していない。地図側で欠損を読み飛ばす。
- 更新と履歴を別々に書く。必ず同一トランザクションにする。

## まとめ

電話と管理表に散らばった配送状況は、更新される場所を一つにすることで整理できました。この案件では、一覧、担当者別検索、地図表示、ステータス更新、配送履歴を実装し、API連携で更新と共有を回して、確認時間を約70%短縮しました。同じ課題なら、画面より先に「何を正とするか」を決めるのが近道です。

---

私は「Web・業務システム／アプリ開発」をお仕事としてお受けしています。配送状況のように情報が分散した業務を、一つの画面とAPIに集約する開発でお役に立てます。
→ [Web・業務システム／アプリ開発について](https://shanaiai.com/services/system/) ／ [ランサーズで相談する](https://www.lancers.jp/profile/navi_work/contact_light)
