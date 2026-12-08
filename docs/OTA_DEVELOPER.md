# ATOMS3R の初回移行と OTA 運用

2026-12-08 時点で検証用実機での汎用 USB 移行（`v0.2.0`）、Wi-Fi OTA（`v0.2.0` → `v0.2.1`）、本番署名鍵による配布が動作しており、現在は監査指摘を反映した `v0.2.2` を準備・検証中。友人宅の未取得オリジナル C++ バイナリと Windows 環境での最終確認が完了するまでは段階的運用を続ける。[検証記録と合格条件](OTA_VALIDATION.md)・[友人向け更新カード](OTA_FRIEND.md)

## 最初に開発者が用意するもの

元の Rust 安定版は main の `937e62272286430637fb0fbb928d0aaecfdb9bf2`。比較した Arduino ソースは同じ履歴の `10460b3`。この実装は `feature/ota-web-migration` で管理する。ファームウェアのビルドと Pages への公開は別操作として実施する。

1. 検証用 ATOMS3R、Atomic Echo Base、Grove G2 の SG90、USB データケーブルと十分な電源を用意する。友人と同じ旧版にテスト用設定を入れ、通常起動時のスロット・Wi-Fi・声・首振りを確認する。開発者が元々保管した **そのビルド** の bootloader と C++ アプリを用意する。出所や動作を特定できない組み合わせは登録しない。
2. 検証用機体で Download Mode に入り、ESP-IDF Python の `esptool --chip esp32s3 --port PORT flash_id`、`get_security_info`、`read_mac` を開発者が確認する。所有者の了解を得て、アクセス制限した暗号化ボリュームの**新規ファイル**へ `read_flash 0 0x800000 PRIVATE_BACKUP.bin` を実行する。別名でもう一度読み、ローカルで SHA-256 の一致を確認する。生データ、復号したアプリ、端末識別子、設定値は公開・CI・チャットへ転記しない。
3. 開発者同席の友人宅では、事前登録した旧版と照合できれば、PC にはブラウザだけでよい。開発者が本人の了解を得て「控えの保存先を選ぶ」を押し、持参した媒体上に新規ファイルを指定する。その後は友人向けカードに沿って進める。USB 許可後に全8 MiBを区間ごとに二度読みする。AES-256-GCM で実機識別子と内容を暗号化し、一回限りの AES 鍵を開発者の RSA-OAEP/SHA-256 公開鍵で包む。保存した暗号文を再読して一致を確認した後に書き込みへ進む。GitHub に送信する処理はない。友人の PC に開発ツール、秘密鍵、平文バックアップを置かない。
4. 旧版と同一のアプリでもスロットの余り領域が異なる場合がある。現行の照合はこの場合も停止する。開発者が出所と設定を私有環境で再確認し、新しい署名付き登録を用意する。それまで既存機体の使用を継続する。USB ドライバや保存先権限が不足する PC ではその場で中止し、開発者が別環境を用意する。

## 保全範囲と照合

| 領域 | 開始 | 長さ | 初回 USB | 通常 OTA |
|---|---|---|---|---|
| bootloader・partition table | 0x0 | 0x9000 | 登録済みの内容と照合 | 書込対象外 |
| NVS | 0x9000 | 0x5000 | 継承可否をメモリ内で検査 | 書込対象外 |
| otadata | 0xe000 | 0x2000 | app0 選択を確認、読取のみ | イメージ検証後に IDF が次の起動先を設定 |
| app0 | 0x10000 | 0x330000 | 旧アプリを照合し、アプリのみ更新 | 非稼働時に更新 |
| app1 | 0x340000 | 0x330000 | 書込対象外 | 非稼働時に更新 |
| SPIFFS | 0x670000 | 0x180000 | 書込対象外 | 書込対象外 |
| coredump | 0x7f0000 | 0x10000 | 書込対象外 | 書込対象外 |

USB は ESP32-S3-PICO-1、実容量 8 MB、既知のセキュリティ状態を要求する。汎用モード（`usb/profile.json` なし）では 6 領域パーティション表、有効な app0 選択の otadata（工場出荷消去済み、またはロールバック済みを含む最高 seq の app0 有効状態）、ESP32-S3 アプリヘッダーを検査する。プロファイル指定時は登録した bootloader、表、otadata、旧 app0 の SHA-256 一致も要求する。app0 方式は現行の配置と過去のアプリ単体移行実績に合わせた選択で、旧 C++ アプリの復帰には非公開バックアップを使う。USB で app1 を使うには、初回から起動選択を書き換える必要がある。

USB 初回に 0x9000 のページ・エントリの CRC、名前空間、文字列・blob を読み、旧 C++ のパスワード付き Wi-Fi、使用中の会話プロバイダー、OpenAI、VOICEVOX の保存値、または既存 Rust 版の有効な `rustchan/config` JSON blob を確認する。破損した `rustchan/config`（インデックスのみ等）は `U17` で停止する。旧版は `secrets.h` だけで正常に動く場合がある。旧バイナリ内だけにある値は Rust に自動継承できない。U17 の場合は旧 C++ のまま、開発者が個別に不足や不一致を確認する。使っていない会話プロバイダー、開放 Wi-Fi、失効キーは個別確認が必要。実際に利用できるキーかどうかは、保全確認後の会話で検証する。

初回アプリはチップ内 MD5 とローカル計算値の照合、その他の全領域は USB ローダー内 MD5 を前後比較する。後者は偶発的な領域変更の検出に使う。アプリの署名検証には ECDSA を用いる。比較は新アプリの起動前に行う。通常起動後には設定保存時の NVS 名前空間作成や音声キャッシュ書き込みがあり得るため、起動後は設定値・既存ファイル・実際の動作も確認する。Rust 側は `take_with(false)`、起動時の読み取り専用ロード、事前消去なしの `nvs_set_blob` / `nvs_set_str`、SPIFFS の自動フォーマット無効を維持する。更新コードは設定の保存・鍵クリアを呼ばない。

## 鍵とビルド

実鍵の保管者、暗号化媒体、パスフレーズ、別媒体の復旧コピーを所有者と決めてから発行する。署名鍵とバックアップ復号鍵は別々に保管する。以下は開発者が暗号化ボリューム内の新規ファイルを指定して実行する例。既存鍵は上書きしない。

```sh
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -aes-256-cbc -out signing.pem
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -aes-256-cbc -out recovery.pem
openssl pkey -in recovery.pem -pubout -out recovery-public.pem
```

署名鍵は所有者だけが読めるモードにする。署名公開点の16進表記は `openssl ec -in signing.pem -pubout -conv_form uncompressed -outform DER | tail -c 65 | xxd -p -c 65` で得る。確認した **04 から始まる130文字の公開点だけ**を `rust/firmware/ota-public.hex` に固定して初回ファームをビルドする（本番用の公開点を設定済み）。署名鍵の紛失・漏えい時は配布を停止し、再確認した USB 移行で新しい公開鍵を導入する。復号鍵を失うと既存の暗号化バックアップを開けない。両方の控えを検証機で復元試験する。

```sh
python3 scripts/firmware.py test
python3 scripts/firmware.py build
npm --prefix tools/usb ci --ignore-scripts
npm --prefix tools/usb test
npm --prefix tools/usb run build
```

ファームは `rust/firmware/target/xtensa-esp32s3-espidf/release/stackchan-firmware.bin`。この app-only bin を使う。IDF の Python は `rust/firmware/.embuild/espressif/python_env/idf5.4_*/bin/python3`。以降の例の `IDF_PYTHON` はこの実行ファイルのパスに読み替える。

## 配布物を作る

1. リリースごとに Cargo.toml と Cargo.lock のパッケージ版を上げる。対象版は数字3組。上の試験とビルドを実行する。
2. `IDF_PYTHON scripts/ota_release.py prepare --image APP_BIN --notes '変更内容' --key PRIVATE_SIGNING_PEM --output STAGING/ota`。画像ヘッダー、プロジェクト名、組み込んだ公開鍵、版、長さを検査し、`releases/vX.Y.Z/` の新規ディレクトリに bin・manifest・署名を生成する。既存版のディレクトリは再利用できない。
3. 初回のみ、`IDF_PYTHON scripts/ota_release.py enroll --backup PRIVATE_REFERENCE_DUMP --bootloader REVIEWED_BOOT_BIN --legacy-image REVIEWED_CPP_APP --recovery-public RECOVERY_PUBLIC_PEM --key PRIVATE_SIGNING_PEM --output NEW_USB_PROFILE_DIR`。開発者同席時の暗号化控えを必須にする。個体別の私有バックアップが既にある場合は `--recovery-public` の代わりに `--mac` を使える。この場合は控えの取得・復元試験を事前に済ませる。登録元の旧 C++ アプリは Pages に含めない。
4. 署名対象は出力した UTF-8 JSON の全バイト（末尾 LF を含む）。署名は ECDSA P-256/SHA-256、各32バイトのビッグエンディアン r と s を連結した64バイト。USB 登録も同形式。署名検証後に JSON を解釈する。本体の信頼の起点は初回 USB で導入する公開鍵。初回 USB ページ自体の信頼の起点は、開発者から伝えた HTTPS サイトとその公開権限。ブラウザ版はページと同じ場所から公開鍵を受け取る。
5. Pages は公開用リポジトリ `atatakeisi/chibi-stackchan-updates` の `main` ルートから配信する。`site/` の HTML・CSS・生成 JS・ライセンスと `.nojekyll` をコピーする。実機受入後、同じリリースで検証した USB 登録3ファイルと、版付き bin に対応する署名済み `manifest.json`・`manifest.sig` を `usb/` へ置く。USB の情報は初回移行試験に合格した版に固定し、通常 OTA の最新版とは独立して管理する。[配布リポジトリ](https://github.com/atatakeisi/chibi-stackchan-updates)・[初回更新ページ](https://atatakeisi.github.io/chibi-stackchan-updates/)
6. 古い版を保持したまま版付き bin を先に公開し、最新ポインターは旧版のまま残す。公開先に同名ファイルが既にあれば中止する。次に `IDF_PYTHON scripts/ota_release.py promote --candidate STAGING/ota/releases/vX.Y.Z --output NEW_POINTER_DIR`。固定 URL の実バイトを HTTPS で再取得し、署名・長さ・SHA-256・既存最新版との差を検査する。生成された manifest.json と manifest.sig を一緒に `ota/` に反映する。初回用の bin と、現在の OTA 端末が参照する版付き bin は公開用リポジトリに保持する。公開は一人の担当者が順番に実施する。キャッシュで片方が古ければ端末は拒否し、起動先を変更しない。Pages を停止したときは更新確認が失敗する。会話時に Pages は参照しない。

USB のライブラリは esptool-js 0.7.1、依存は package-lock.json で固定し、同一サイトの JS に束ねる。実行時 CDN・解析・ログ送信なし。USB 側の esptool-js、pako、atob-lite のライセンスは `site/licenses/` に収録。ファームには MIT のプロジェクトコード、M5Unified 由来の BMI270 設定、ESP-IDF、esp-rs、RustCrypto、MPL-2.0 の Symphonia などが含まれる。配布候補ごとに Cargo.lock と ESP-IDF/コンポーネントの notices・ライセンス・対応するソース入手先を公開物に揃え、権利表示をレビューしてから公開する。

## 本体での更新と復旧

同一 Wi-Fi の設定メニューから新版を確認する。通常モード限定の POST、起動ごとの乱数トークン、mDNS 名または STA の IP と Origin の一致をチェックする。HTTP 側は一件だけ要求を受け付け、先に受理した設定保存を済ませてからデバイスタスクが処理する。確認画面の署名済み版を保持し、30秒以内に本体を一旦離してから正面を2秒押すと実行する。会話・録音・サーボ動作を同時に進めず、LCD に進捗を表示する。設定 AP の `192.168.4.1` では実行できない。

固定 HTTPS 配布元だけを使用する。リダイレクトを追跡せず、SNTP による時刻設定、証明書バンドル、ホスト名、有効期限検査を用いる。署名、ボード、版、サイズ、固定 URL、イメージ記述子、ストリーム SHA-256 を照合する。稼働スロット・選択スロット、8 MiB、全6領域を実行時にも照合する。2 KiB 単位で非稼働スロットへ書き、受信完了と IDF の `esp_ota_end` 後にだけ起動先を変更する。切断・容量超過・短い応答・照合失敗では起動先を維持する。証明書の日付検査は SDK 全体の設定なので、SNTP が使えない環境では既存のクラウド会話にも影響し得る。実機受入で時刻同期直後の起動挨拶まで確認する。

新アプリが PENDING_VERIFY で起動した場合は60秒の監視を開始する。NVS、SPIFFS、ボード・LCD、マイク、設定サーバー、STA 接続が初期化できた時点で有効化する。外部 AI の返答は条件に含めない。未確認のままタイムアウトしたら再起動する。古い bootloader がこの状態遷移を実装しているかは実機でのみ判定できる。bootloader の交換、eFuse 変更はこの手順に含めない。

- **USB 中断／起動失敗**。友人画面では再実行しない。開発者が同意を得て Download Mode に入れ、元の暗号化控えを使う。復号だけを試すには `IDF_PYTHON scripts/ota_backup.py BACKUP.chbk --key RECOVERY_PRIVATE_PEM --mac DEVICE_MAC`。復号した内容はメモリ内で検査する。
- **USB 復旧のプレビュー**。`IDF_PYTHON scripts/ota_recover.py --backup BACKUP.chbk --key RECOVERY_PRIVATE_PEM --port PORT`。機体・実容量・セキュリティ・表・bootloader・現行 otadata を確認して、元アプリの書込先・長さ・`selector SHA-256` を提示する。友人の設定を含み得る元アプリはメモリ内に留める。内容の説明と所有者の承認後、同じ引数に `--apply --confirm-selector SELECTOR_SHA256` を追加する。毎回照合をやり直し、プレビュー時点と起動先が変わっていれば中止する。再接続による書込再試行は行わず、アプリの読戻しと残り領域の照合後にだけリセットする。
- **復旧の限界**。上記は初回 app0、および CRC とスロット選択が明確な VALID／UNDEFINED 状態を対象とする。NEW／PENDING_VERIFY／INVALID、曖昧な選択、異なる機体や bootloader は停止する。生バックアップで個体登録した機体は、開発者が暗号化媒体上の原本から元の app0 を取り出し、同じ検証と承認を行う。適用可能な復旧手段を検証機で再現できない bootloader・状態を友人に配布しない。全フラッシュ書き戻しや otadata の初期化で回避しない。
- **U10–U17**。U10 は配布物の準備・署名、U11 は未選択、U12 は接続・登録照合、U13 は控え、U14 は書込、U15 は読戻し、U16 はリセット、U17 は保存設定の事前確認。本体画面 U02 は更新処理を停止した状態。元の動作と現在版を確認し、実値を送らず開発者が調査する。

仕様は [ESP-IDF 5.4.2 OTA](https://docs.espressif.com/projects/esp-idf/en/v5.4.2/esp32s3/api-reference/system/ota.html)、[ATOMS3R の Download Mode](https://docs.m5stack.com/en/core/AtomS3R)、[esptool-js v0.7.1](https://github.com/espressif/esptool-js/tree/v0.7.1) を参照。
