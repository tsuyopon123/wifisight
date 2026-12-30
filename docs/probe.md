# 外部 Probe

GUI を動かす PC とは別のデバイス（ミニ PC、Raspberry Pi などのシングルボードコンピュータ）で計測できる。
このデバイスを **外部 Probe** と呼ぶ。
計測専用のデバイスを分けることで、**PC の通信状況に左右されない安定した計測**ができる。

PC の Wi-Fi で計測すると、計測と通信が同じ無線を取り合う。
接続中は OS がスキャンを間引くことがあり、計測結果が PC の通信状況に左右される。
逆に、スキャン中は無線が接続中のチャネルを離れるので、通信が途切れることがある。

Probe の Wi-Fi はどのアクセスポイントにも接続せず、計測だけに使う。
そのためスキャンが間引かれず、毎回同じ条件で計測できる。
PC は Wi-Fi でインターネットにつないだまま作業を続けられる。

Probe と PC は IP で到達できればよい（有線直結、LAN など）。
Probe を会場の離れた場所に置き、LAN 越しに計測することもできる。

Probe 側で `wifisight-cli serve` を動かし、GUI の ⚙ 設定 › Probe にそのアドレスを入力する。

```
[Probe（ミニ PC、Raspberry Pi など）]  自身の Wi-Fi でスキャン
            │  wifisight-cli serve (:8737)
            │  IP で到達できるネットワーク（有線直結、LAN など）
            │
[PC]  GUI の ⚙ 設定 › Probe に <host>:8737
```

GUI に対して、Probe は生のスキャン結果（`RawBss` と hex の IE）を HTTP で JSON として返すだけである。
解析は PC 側の `wifi-core` が行い、OUI DB も PC 側のものを使う。
そのため、Probe 側の CLI を更新しなくても PC 側の解析の改善が反映される。
ブラウザ用の UI（`/ui`）と `/bss` だけは、Probe 側の `wifi-core` で解析した結果を使う。

## 対応するデバイス

Linux を推奨する。
`wifisight-cli` は Windows でも動くが、macOS では CLI 単体で BSSID を取得できないので Probe には向かない。

6 GHz を計測するには、6 GHz に対応した Wi-Fi（mt7921u などの USB アダプタを含む）が必要である。
複数の Wi-Fi インターフェースがあるデバイスでは、GUI の Interface 一覧から計測に使うものを選ぶ。

## セットアップ（Linux）

1. Probe 用の `.deb` を入れる。
   [Releases](https://github.com/tsuyopon123/wifisight/releases) の `wifisight-probe_<バージョン>_amd64.deb`（Raspberry Pi などの aarch64 機では `_arm64.deb`）を使う。

   ```sh
   sudo apt install ./wifisight-probe_<バージョン>_arm64.deb
   ```

   `wifisight-cli` が `/usr/bin/` に入り、systemd の `wifisight-probe.service` が有効になって、すぐに `0.0.0.0:8737` で待ち受ける。
   デバイスの起動時にも Probe として動く。
   更新は新しい `.deb` を同じように入れる。
   待ち受けるアドレスを変えるときは `sudo systemctl edit wifisight-probe` で `ExecStart` を上書きする。
   上書きでは、先に空の `ExecStart=` 行で元の値を消してから新しい `ExecStart=` を書く（消さないと `ExecStart` が 2 つになり、サービスが起動しない）。

   以前の手順で `/etc/systemd/system/wifisight-probe.service` を自分で作った場合は、そちらが優先されるので削除してから `sudo systemctl daemon-reload` する。

2. `.deb` を使わない場合は、`wifisight-cli-<バージョン>-linux-x86_64.tar.gz`（aarch64 機では `linux-aarch64`）を展開して `/usr/local/bin/` に置くか、デバイス上で `npm ci && npm run build:probe`（CLI に埋め込む `/ui` の UI を作る。Node.js 22 が必要）のあと `cargo build -p wifi-cli --release` でビルドする。
   systemd で常駐させるには、`.deb` と同じ unit（[crates/wifi-cli/deb/wifisight-probe.service](../crates/wifi-cli/deb/wifisight-probe.service)）を `/etc/systemd/system/` に置き、`ExecStart` のパスを `/usr/local/bin/wifisight-cli` にして `sudo systemctl enable --now wifisight-probe` する。

3. スキャンに使う Wi-Fi インターフェースは、どのアクセスポイントにも接続しないでおく。接続中のインターフェースではスキャンを間引くドライバがある。

## PC と有線で直結する

DHCP サーバーのない直結リンクでは、リンクローカルアドレス（169.254.x.x）と mDNS で PC から Probe に到達できる。
Probe はデフォルトルートを配らないので、PC のインターネット接続は Wi-Fi 側に残る。

NetworkManager を使うデバイスでは、次のように設定する。

```sh
sudo nmcli con add type ethernet ifname eth0 con-name probe-eth ipv4.method link-local ipv6.method link-local
sudo nmcli con up probe-eth
sudo hostnamectl set-hostname wifiprobe     # PC からは wifiprobe.local として見える
```

既定の DHCP プロファイル（`Wired connection 1` など）が優先されて IP アドレスが付かないときは、そのプロファイルを削除するか `autoconnect no` にする。

PC 側の設定は不要である。
DHCP サーバーがない Ethernet には、macOS が 169.254.x.x のアドレスを自動で割り当てる。

## 使い方

GUI の ⚙ 設定 › Probe に `<host>:8737`（直結の例では `wifiprobe.local:8737`）を入力する。
Interface の一覧が Probe 側のものに切り替わり、ステータスバーのインターフェース名が `probe:wlan0` のようになる。
Probe 欄を空にすると PC の Wi-Fi での計測に戻る。

iPad など GUI を入れられない端末では、ブラウザで `http://<host>:8737/ui`（直結の例では `http://wifiprobe.local:8737/ui`）を開くと、デスクトップ版と同じ UI（スキャナ、チャネル、信号、ローミングログ、サーベイ）で Probe の計測結果を見られる。
iPadOS / Safari 16.2 以降が必要である。
アップデートと OUI DB のダウンロードはデスクトップ版だけの機能で、ブラウザでは使えない。
サーベイの自動保存はブラウザの localStorage（Safari では約 5 MB）に入るので、大きな間取り図を使うときは Save… で保存する。
自動保存は開いたアドレスごとに分かれる（`wifiprobe.local:8737` と IP アドレスで開いたときは別扱い）ので、いつも同じアドレスで開く。
ベンダー名を出すには、IEEE の [oui.csv](https://standards-oui.ieee.org/oui/oui.csv) を誰でも読める場所（例: `/usr/local/share/wifisight/oui.csv`）に置き、`sudo systemctl edit wifisight-probe` で `ExecStart` に `--oui` を足す。

```ini
[Service]
ExecStart=
ExecStart=/usr/bin/wifisight-cli --oui /usr/local/share/wifisight/oui.csv serve --listen 0.0.0.0:8737
```

unit は `DynamicUser=yes` で動くので、ホームディレクトリなどに置くと読めない（読めないときは起動ログに warning が出る）。

Probe の応答は CLI からも確認できる。

```sh
curl wifiprobe.local:8737/scan | jq '.bss | length'
```

API は次のとおりである。

| エンドポイント | 内容 |
|---|---|
| `GET /` | ヘルスチェック（アプリ名、バージョン、OS） |
| `GET /interfaces` | Wi-Fi インターフェースの一覧 |
| `GET /scan?iface=wlan0` | スキャン結果（生、GUI が使う） |
| `GET /bss?iface=wlan0` | Probe 側で解析したスキャン結果（`wifisight-cli scan --json` と同じ形） |
| `GET /link?iface=wlan0` | 接続中のリンク（BSSID、送受信レート、MCS、NSS）。未接続なら `null` |
| `GET /check?target=ping4%20gateway&count=5` | Probe から ping・DNS・HTTP を 1 件実行し、成否と時間を返す。ヘッダー `X-WiFiSight: 1` が必要 |
| `GET /ui` | ブラウザ用の UI（デスクトップ版と同じ画面、HTML 1 ファイル） |

GUI は `/link` を 1 秒ごとに呼び、ステータスバーとローミングログに使う。
Probe はふだん未接続で計測するので `null` が返る。
Probe の位置でローミング試験をするときは、Probe を試験する SSID に接続しておく（例: `nmcli device wifi connect <SSID>`）。
古い Probe は `/link` に 404 を返すが、GUI はそれを無視するのでスキャンには影響しない。

`count` は ping の回数で、1〜10 を指定できる（省略時は 1）。
DNS と HTTP は `count` にかかわらず 1 回だけ実行する。
2 以上を指定すると、進行中のスキャンが終わるのを待ってから実行し、その間はほかのクライアントのスキャンも待たせる。
`/check` の `target` には `ping4 ホスト`、`ping6 ホスト`、`dns 名前 レコード @サーバ`、`http URL` のどれかを書く。
`dns` のレコードは `A`、`AAAA`、`CNAME`、`HTTPS`、`MX`、`NS`、`PTR`、`SOA`、`SRV`、`TXT` から選び、省くと `A` になる。
`PTR` の名前には IP アドレスをそのまま書ける。
ホストとサーバには `gateway`（デフォルトゲートウェイ）も使える。
`dns` でサーバを省くと、OS に設定された DNS サーバへ直接問い合わせる（systemd-resolved のキャッシュは通らない）。
`@gateway` は IPv4 のゲートウェイを指す。
HTTP は、接続先と Probe の状態に応じて IPv4 と IPv6 のどちらかを使う。
HTTPS で信頼するのは公的な認証局の証明書だけなので、社内の認証局の証明書を使うサーバーは失敗と出る。
環境変数 `HTTP_PROXY` などのプロキシは使わない。
送信元のインターフェースは指定できず、Probe の経路表に従う。
有線で LAN につないだ Probe では、有線側の通信を確かめることになる。
Wi-Fi の通信を確かめるには、Probe を試験する SSID に接続し、デフォルトルートを Wi-Fi 側に向ける。

```sh
curl -H 'X-WiFiSight: 1' 'wifiprobe.local:8737/check?target=ping4%20gateway&count=5'
```

## セキュリティ

API に認証はない。
`/check` のほかは読み取り専用である。
`/check` は、呼び出した側が指定した宛先へ Probe から通信する。
応答は成否、時間、短い説明（DNS で得た最初のレコード、HTTP のステータスなど）だけで、HTTP の本文は返さない。
同じ LAN の人が開いた無関係な Web ページから呼ばれないよう、次の要求は断る。

- ヘッダー `X-WiFiSight: 1` がない
- Probe を `probe.example.com` のようなドメイン名で指している。IP アドレス、`.local` の名前、ドメインの付かないホスト名は使える

ただし認証の代わりにはならず、LAN 内の機器は、Probe から届く範囲のホストやポートの有無を調べられる。
`.deb` は入れた直後から `0.0.0.0:8737` で待ち受ける。
信頼できるネットワークだけで使い、必要なら `--listen <IP>:8737` で待ち受けるアドレスを絞る。

## トラブルシュート

| 症状 | 確認すること |
|---|---|
| `wifiprobe.local` の名前解決ができない | Probe で `systemctl status avahi-daemon` を確認する。解決できなければ、Probe の IP アドレスを Probe 欄に直接入れる |
| `permission denied` の警告が出る | unit の `AmbientCapabilities=CAP_NET_ADMIN` が有効か確認する。この権限がないと、Probe は前回のキャッシュ結果しか返さない |
| ping だけが `ping isn't permitted here` になる | 権限なしの ping が無効になっている（`.deb` で入れた場合は自動で有効になる）。`/etc/sysctl.d/` に `net.ipv4.ping_group_range = 0 2147483647` を書いて `sudo sysctl --system` する |
| Raspberry Pi でスキャンが遅い、または失敗する | 電圧低下の可能性がある。`vcgencmd get_throttled` が `0x0` 以外なら、電源かケーブルの給電能力が足りない |
| 直結したら PC のインターネット接続が切れた | Probe の eth0 が `link-local` になっているか（DHCP でルーターを配っていないか）を確認する |

## Probe なしでの動作確認

PC 自身で `serve` を動かすと、Probe 経由の動作を確認できる。

```sh
npm run build:probe   # /ui の UI（初回と src/ を変えたとき）
cargo run -p wifi-cli -- serve --listen 127.0.0.1:8737
```

GUI の ⚙ 設定 › Probe に `127.0.0.1:8737` を入力する。
