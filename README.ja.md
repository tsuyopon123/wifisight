<img src="src-tauri/icons/icon.svg" width="128" alt="WiFiSight icon">

# WiFiSight

[English](README.md) | 日本語

Web サイト：https://wifisight.tsuyopon.dev/ja/

WiFiSight はイベント NOC のための Wi-Fi スキャナです。
会場の事前サーベイから設営後の検証、会期中の監視までを 1 つのツールでこなせます。

## 特長

### AP 名の表示

AP がビーコンで通知している AP 名を、一覧にそのまま表示します。
「この BSSID はどの AP か」を管理画面と突き合わせる必要がなく、電波の弱い AP や不調な AP をその場で特定できます。
多くの業務用 AP ベンダーの形式に対応しています。

> [!NOTE]
> AP 名はコントローラや AP 側で通知を有効にしたときだけビーコンに載ります。Aruba の `advertise-ap-name` に相当する設定を、SSID ごとに有効にしてください。

### 外部 Probe に計測を任せられる

Raspberry Pi やミニ PC で `wifisight-cli serve` を動かせば、計測をそのデバイスに任せられます。
Probe を会場の離れた場所に置けば、LAN 越しにその場所の電波をリモートで監視できます。

手元の補助デバイスとして使うこともできます。
Wi-Fi 接続中の PC で計測すると、OS がスキャンを間引くため、安定して計測できません。
Probe はどこにも接続せず計測だけに使うので、毎回同じ条件で計測でき、PC はインターネットにつないだまま作業できます。
詳しくは [docs/probe.md](docs/probe.md) を参照してください。

### どの OS でも同じ解析結果

macOS、Windows、Linux で動き、解析は共通の `wifi-core` が行うので、どの環境でも同じ結果を表示します。

![screenshot](docs/screenshot.png)

## 機能

- スキャン：周囲の BSS を一覧表示します。SSID、BSSID、ベンダー、AP 名、チャネルと幅、RSSI、Noise、SNR、セキュリティ、PHY、NSS、最大 PHY レート、接続クライアント数、チャネル使用率、11k/v/r、国コードを確認できます。信号強度の推移、2.4/5/6 GHz のスペクトラム、チャネルごとの混雑度、全 IE のデコード結果も表示します
- サーベイ：図面の上で現在地をクリックして計測すると、ヒートマップと AP の推定位置を描きます。結果は `*.survey.json` に保存されます
- 通信チェック：指定した対象への ping（IPv4 / IPv6）・DNS（A、AAAA、MX など）・HTTP を、PC または Probe から 5 秒ごとに確かめます。遅延の推移とパケット損失を表示し、サーベイでは地点ごとに測って図面に表示できます。初期状態はオフです。通信は既定の経路を通るので、有線をつないでいるときは Wi-Fi の確認になりません。スキャン中は遅延と損失が増えるので、正確に測るときはスキャンを一時停止するか、間隔を長くします
- リンクとローミングの記録：スキャンを一時停止している間も、接続中の AP を毎秒確認します。ステータスバーにリンク速度を表示し、ローミングの記録には AP が変わるたびに前後の RSSI と送信レートを残します（[下記](#リンク速度とローミング)を参照）
- AP の変化ログ：スキャンの動作中に、AP の検出、消失、SSID・チャネル・幅・セキュリティの変更を時刻つきで記録します。「監視対象」に自分の SSID を入れると、自分の AP の変化と、その SSID を使い始めた未知の BSSID だけを表示します。PC または Probe を動かさずに使います。-75 dBm より弱い AP は記録せず、最初の数分（リアルタイムでは 3 分）に見つけた AP は元からあったものとして扱います。変化は 1〜2 分続くと記録し、消失の記録にはリアルタイムで最大 6 分、30 秒間隔では最大 20 分かかります。一時停止やサーベイのあとは、最初からやり直します
- タイムライン：遅延、パケット損失、電波強度、ローミング、AP の変化を 1 本の時間軸に並べ、問題が Wi-Fi 側か上流側かを見分けやすくします。通信チェックが失敗した時間と遅くなった時間を一覧にし、最初に見る場所を示します。gateway が応答し続けていれば「上流」、gateway も応答せず、電波の低下やローミングがあれば「Wi-Fi」です。
  これは手がかりであって、断定ではありません。判定には、宛先に `ping4 gateway`（または `ping6`）が必要です。
  ホイール、ピンチ、または範囲のドラッグで拡大できます。グラフの下の帯には全体が表示されます。
  どのタブを開いていても、アプリの起動中は記録し、この PC に 7 日間残します（Probe のページをブラウザで開いた場合は、ページを閉じるまで）。
- 外部 Probe：別のデバイスで計測します。手順は [docs/probe.md](docs/probe.md) を参照してください
- CLI：GUI と同じ解析結果を、表、JSON、JSONL ログで出力します
- エクスポート：CSV と JSON で保存できます
- 表示言語：日本語と英語。OS の言語に合わせ、設定で切り替えられます。エクスポートするファイルの項目名は英語のままです

一覧は `band:5 !sec:open, rssi<-75` のような書き方で絞り込めます（空白が AND、カンマが OR、`!` が否定）。
アプリ内で `?` を押すと、フィルタの構文とキーボードショートカットの一覧が出ます。

### リンク速度とローミング

各 OS が現在のリンクについて返す値は次のとおりです。

| OS | 送信レート | 受信レート | MCS / NSS |
|---|---|---|---|
| Linux | ✓ | ✓ | ✓（HT/VHT/HE/EHT） |
| macOS | ✓ | – | ✓（CoreWLAN の非公開 API で取得。今後の macOS で使えなくなる可能性があります） |
| Windows | ✓ | ✓ | – |

macOS と Windows 11 24H2 以降は、位置情報の許可がないと BSSID を返さないため、リンクを表示できません。Linux で Wi-Fi 7 のマルチリンク接続をしているときは、BSSID の代わりに AP MLD アドレスを表示します。

## インストール

### 対応 OS

| OS | 最低バージョン | GUI | CLI | 配布形式 |
|---|---|:-:|:-:|---|
| macOS（Apple Silicon、Intel） | macOS 11 | ✓ | ✓ | Homebrew / `.dmg` / `wifisight-cli-*.tar.gz`（CLI） |
| Windows（x64） | Windows 10 | ✓ | ✓ | `-setup.exe` / `-portable.exe` / `wifisight-cli-*.exe`（CLI） |
| Linux（x64、arm64） | Ubuntu 22.04 / Debian 12 | ✓ | ✓ | `.deb` / `wifisight-cli-*.tar.gz`（CLI） / `wifisight-probe_*.deb`（Probe） |
| Android | – | 予定 | – | – |

ファイルはすべて [Releases](https://github.com/tsuyopon123/wifisight/releases) に置いています。
コード署名をしていないため、macOS と Windows では初回起動時に警告が出ます。対処は各 OS の節を見てください。

### macOS

Homebrew でインストールできます。

```sh
brew install --cask tsuyopon123/tap/wifisight
```

`.dmg` を使う場合は、アプリをアプリケーションフォルダにコピーして起動します。
どちらの方法でも、起動できないときは、システム設定 › プライバシーとセキュリティ で「このまま開く」を押してください。

### Windows

`-setup.exe` でインストールします。インストールせずに使うなら `-portable.exe` を使います（WebView2 が必要です。Windows 11 には標準で入っています）。
SmartScreen の画面が出たら、「詳細情報」→「実行」を選びます。

### Linux

```sh
sudo apt install ./<ファイル名>.deb
```

### アップデート

起動時に新しいリリースを確認し、あればステータスバーのバージョンの隣に「vX available」と表示します。勝手に更新はしません。
更新するには、設定 › Updates の「Check for updates」を押します。ダウンロードとインストールのあと、アプリを再起動します（Linux では `.deb` のインストールにパスワードを求められます）。
起動時の確認が不要なら、同じ場所の「Check on launch」をオフにしてください。
通常は正式版（`v0.1.1` のように後ろに何も付かないバージョン）だけを対象にします。beta も受け取るなら、同じ場所の「Include beta releases」をオンにしてください。`-portable.exe` では更新せずに Releases ページを開きます。

### 権限

スキャン結果を取得するには、次の権限が必要です。

| OS | 必要な権限 |
|---|---|
| macOS | 位置情報サービス。許可しないと SSID と BSSID が取得できません。初回起動時に許可を求められます。なお、CLI 単体では BSSID を取得できません |
| Windows | Windows 11 24H2 以降は、設定 › プライバシーとセキュリティ › 位置情報 で「デスクトップ アプリに位置情報へのアクセスを許可する」をオンにします |
| Linux | スキャンの開始に `CAP_NET_ADMIN` が必要です。`.deb` はインストール時に自動で付与します（失敗したときは `sudo setcap cap_net_admin+ep /usr/bin/wifisight` を実行してください）。権限がないときは `nmcli` 経由で再スキャンを試み、それも失敗するとキャッシュ済みの結果を表示します |

### CLI のみ

`wifisight-cli` は同じリリースページに別ファイルとして置いています。
`linux-x86_64`、`linux-aarch64`（Raspberry Pi など）、`macos-universal`、`windows-x86_64` 向けがあります。
`.tar.gz` を展開し（Windows 版は `.exe` のまま）、`PATH` の通った場所に置いてください。

```sh
tar -xzf wifisight-cli-<バージョン>-linux-aarch64.tar.gz
sudo mv wifisight-cli /usr/local/bin/
```

Rust（stable）があれば、ソースからもインストールできます。

```sh
cargo install --git https://github.com/tsuyopon123/wifisight wifi-cli
```

Linux で外部 Probe にするなら、同じページの `wifisight-probe_<バージョン>_<amd64|arm64>.deb` を入れると、CLI と、起動時に `serve` を動かす systemd のサービスが入ります。詳しくは [docs/probe.md](docs/probe.md) を見てください。

## CLI

インストールの方法は [CLI のみ](#cli-のみ) を見てください。主なコマンドは次のとおりです。

```sh
wifisight-cli interfaces
wifisight-cli scan                # 表で表示
wifisight-cli scan --json         # 解析済みの JSON
wifisight-cli scan --raw          # OS から取得した生データ（IE は hex）
wifisight-cli watch --interval 5 -o survey.jsonl
wifisight-cli link                # 現在のリンク（BSSID、レート、MCS）を JSON で表示
wifisight-cli serve               # 外部 Probe として :8737 で待ち受け
```

`--raw` の出力は不具合報告や `wifi-core` のテストデータに使えます。

## 開発

### ビルド

Rust（stable）と Node.js 22.18 以降（自己チェック用の `.ts` を直接実行するため）が必要です。
Linux では次のパッケージも入れてください。

```sh
sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev
```

```sh
npm install
npm run tauri dev     # 開発モードで起動
npm run tauri build   # 配布用バンドルを作成（.app/.dmg、-setup.exe、.deb）
npm run build:probe   # CLI が /ui で配信する UI。CLI のビルド前に必要
cargo run -p wifi-cli -- scan   # CLI を実行
```

`npm run tauri build` はアプリ内アップデート用のファイルにも署名します。そのため `TAURI_SIGNING_PRIVATE_KEY`（と `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`）を設定していないと、「A public key has been found, but no private key」で失敗します。
鍵がない場合は、それらのファイルを作らずにビルドしてください：`npm run tauri build -- --config '{"bundle":{"createUpdaterArtifacts":false}}'`

macOS の位置情報の権限は `.app` ごとに付与されるため、`npm run tauri dev` ではターミナルに付与されることがあります。
確実に試すなら、`npm run tauri build -- --debug` で作った `.app` を起動してください。

`npm run dev` で http://localhost:1420 を開くと、UI だけを確認できます。
ブラウザからはスキャンできないので、スキャン結果の欄はエラー表示になります。

`THIRD_PARTY_LICENSES.html` はアプリに同梱され、CI がビルドのたびに再生成します。
依存を変えたあとにローカルでも更新するなら、`cargo about generate about.hbs -o THIRD_PARTY_LICENSES.html` を実行してください（`cargo install cargo-about --locked --features cli` で入ります）。

### 構成

各 OS 向けのスキャナは生の BSS 情報と IE を集めるだけで、解析はすべて共通の `wifi-core` が行います。

| パス | 内容 |
|---|---|
| `crates/wifi-core` | IE の解析（OS 非依存） |
| `crates/wifi-scan` | OS 別のスキャナ（macOS は CoreWLAN、Windows は Native Wifi API、Linux は nl80211） |
| `crates/wifi-cli` | CLI（`wifisight-cli`） |
| `src-tauri` | Tauri のバックエンド |
| `src` | UI（TypeScript、Canvas） |
| `site` | Web サイト（静的 HTML。Cloudflare Workers で公開） |

### テスト

```sh
cargo test -p wifi-core -p wifi-scan -p wifi-cli
npm run check                # UI の自己チェック（src/*.check.ts）
npm run e2e                  # サーベイ画面を headless Chrome で確認（Chrome が必要。見つからなければ CHROME にパスを設定）
npm run screenshots          # Web サイトのスクショ（site/img/）をモックデータで撮り直す
```

GitHub Actions が macOS、Windows、Ubuntu でテストを実行し、CLI と GUI のバンドルを作ります。
`v*` タグを push すると、バンドルを添付したドラフトのリリースが作られます。

## ライセンス

[MIT](LICENSE)
