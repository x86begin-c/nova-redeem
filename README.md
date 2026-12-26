# Nova Redeem

可独立部署的中文商品兑换站与商家发码后台。Rust 服务端内嵌页面和静态资源，运行时无需 Node.js 或额外数据库。

- 买家在 `/` 输入商品卡密，先核对规格再兑换。支持批量预览、逐张核销、人工交付查单和导出结果。
- 商家在 `/ops/` 查看可售商品、用分销账户余额发码、导出 TXT、停用、恢复或作废未兑换卡密，并查询兑换订单。
- 服务器通过 NovaCard v1 接口处理业务。卡密签发、库存分配、钱包扣费、退款和交付由接入的平台负责。

**运行前需要可用的 NovaCard v1 接口或兼容实现。** 商家发码需平台返回 `serviceFeeUsdMinor` 与 `price` 两项整数美分报价。缺少分步计费字段时，页面会停止发码。旧批次按原预付凭证处理。这个仓库只包含兑换站与商家端。页面可以单独启动，兑换和发码需要连接接口服务。请向你的平台运营方索取接口根地址、测试商品和分销权限。示例地址仅用于同机联调。

## 兑换状态与界面

1.3 版使用暖白和低饱和金色主题。品牌名称从站点配置读取，静态标志、票券插图和样式都在 `public/` 中。修改后重新构建即可生效。

- 主站支持预检标记时，未使用卡密返回 `paused: true` 代表当前暂停兑换。买家看不到商家报价和账户详情，可保留原码稍后再验证。批量兑换跳过预检时暂停的卡密。恢复后刷新结果并选择「继续兑换」，即可核对剩余商品。点击「确认兑换」才会核销，先前的交付结果仍可查看。
- 暂停兑换不改变有效期。商家可在卡密记录中核对浮动上限和现价，处理后请持码人重新验证。发码批次中的未使用数量包含暂停兑换的卡密。
- 旧接口没有 `paused` 字段时仍由核销请求判定结果。预检不会锁定价格。

## 快速开始

可从 [Releases](https://github.com/x86begin-c/nova-redeem/releases) 下载 Linux x86_64 发行包和对应校验文件，在空目录中解压。服务仅监听回环地址。

```sh
sha256sum -c NovaRedeem-linux-x86_64.tar.gz.sha256
tar -xzf NovaRedeem-linux-x86_64.tar.gz
cd nova-redeem
sha256sum -c SHA256SUMS
umask 077
cp -n .env.example .env
# 设置 NOVA_BASE 和站点名，首次联调请连接测试平台
./nova-redeem
```

打开 [本机兑换页](http://127.0.0.1:3887/) 或 [商家后台](http://127.0.0.1:3887/ops/)。`/healthz` 只反映进程存活。请用一张测试卡密在首页逐步验证商品、兑换和查单。

## 从源码构建

使用 Rust 1.92 或以上版本，保留 `Cargo.lock`。所有配置均从进程的工作目录读取，环境变量优先于 `.env`。请确保文件保存为 UTF-8 编码。

```sh
git clone https://github.com/x86begin-c/nova-redeem.git
cd nova-redeem
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
cargo build --locked --release
cp -n .env.example .env
chmod 600 .env
# 编辑 .env 之后从仓库根目录启动
./target/release/nova-redeem
```

Windows 开发机也可在项目目录运行 `cargo run --locked --release`。修改前端资源后需重新编译。

## 配置

| 变量 | 示例或规则 |
| --- | --- |
| `NOVA_BASE` | 平台根地址，例如 `https://cards.example.com`。不要附加路径或查询参数。仅回环地址允许 HTTP |
| `REDEEM_PORT` | 默认为 `3887` |
| `REDEEM_NAME` | 导航栏站点名，1–32 个字符 |
| `REDEEM_PUBLIC_HOST` | 本机留空，上线填写兑换站域名，例如 `redeem.example.com` |
| `REDEEM_API_KEY` | 商家后台使用的服务端分销密钥 |
| `REDEEM_OPS_PASSWORD` | 该站独立的商家密码，使用 24–192 字节的随机值，可用 `openssl rand -hex 24` 生成 |

配置文件按每行 `KEY=value` 编写，无需引号，不支持行尾注释。只开放买家兑换时，最后两项都留空。配置商家后台时，需同时设置两项并重启。不要把密钥、密码或发码内容写入公开仓库、网页代码或访问日志。

### 商家开通

1. 在主站完成审核并达到平台指定等级，或由管理员单独授权。
2. 在「开放 API」为该站新建单独密钥。填写兑换服务器的出口 IP，限制当日预算和有效期。建议只授予 `cdk:read`、`cdk:issue`、`cdk:manage`。
3. 在兑换服务器配置密钥和商家密码，重启服务后访问 `/ops/`。认证会话存于进程内，30 分钟过期，重启后需重新登录。
4. 在测试环境选择商品，分别确认服务费、商品本金和数量。发码时从发码账户钱包扣除每张服务费，停用、过期或作废均不退服务费。买家兑换时才由发码账户按张承担本金。若商品返回专用卡预算，商家确认后按报价使用或自动开设兑换专用卡，优先用卡内余额，补足预计消费和预留金。以确认的单次上限约束卡片费用及入卡额，余款归商家。库存、人工和仅授权钱包本金的旧批次沿用钱包扣本金的方式。钱包余额或当日密钥额度不足时保留卡密未使用状态。新生成的完整卡密可下载，请单独保管。
5. 记录仅覆盖当前密钥签发的卡密。轮换密钥后，在主站账户的卡密分销页查询历史记录。若断网后发码结果未确认，重新登录同一标签页会按原请求编号查批次。也可在「核对发码请求」输入请求编号，只查摘要和已收费用。查到记录后从主站验证身份导出，避免重复购买。重试须沿用原编号、商品、报价版本和地区等原参数。

### 买家兑换

- 单张或每行一张，一次最多 20 张。批量兑换逐张提交，部分无效不影响其他有效码。
- `demo` 只返回模拟凭证。`stock` 交付库存中的商品激活码。`manual` 创建待处理订单，商家在平台交付后，买家凭原卡密查结果。
- 卡密本身是领取凭证。查单也需要原卡密，订单号只用于核对。请勿输入第三方账号、登录密码、Cookie 或 API 密钥。
- 浏览器不会把买家完整卡密持久化到本地存储。下载文件和剪贴板可能包含交付内容，请自行妥善保管。

## 部署到 Linux

将二进制和 `.env` 放到 `/opt/nova-redeem`。以独立低权限用户运行，设置 `.env` 为该用户可读的 0600 文件。源码中提供 [systemd 服务](deploy/nova-redeem.service) 和 [Caddy 配置片段](deploy/Caddyfile)。

在同机 HTTPS 代理接收公网连接时，把 `REDEEM_PUBLIC_HOST` 与 Caddy 域名改为自己的域名。代理必须覆盖 Host、X-Forwarded-Proto 和 X-Nova-Client-IP。若经过 CDN，须在可信边界校验真实客户端来源。不要直接暴露后端端口。建议在反向代理额外限制 `/ops/` 至商家的管理网络，不记录请求头和请求体。

```sh
# 已准备好 nova-redeem 系统用户、工作目录和配置文件
sudo install -m 0644 deploy/nova-redeem.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now nova-redeem
sudo systemctl status nova-redeem
```

## 地区与服务费

规格返回 `markets` 时，可选择已开放的付款地区。界面展示当地币种和美元本金，发码时一并提交地区代码 `paymentCountry` 及报价版本 `revision`。发码和兑换分两步核算。商家应预留兑换资金，密钥日限额余量与发码钱包余额分开计算。地区、服务费和本金都来自主站报价，兑换站只负责确认和展示。时间统一使用北京时间。

当平台返回的 `cardBudget.maximumCharge` 等于同地区的本金加预留，并且没有超过钱包上限时，发码人可选择浮动结算或固定本金。选择浮动结算并确认后，兑换站将 `maximumCharge` 和 `cardQuote` 一并提交。平台按兑换时的同地区成交价扣款，超限或停售时保留卡密未核销。卡内余款归发码人。固定本金模式不提交 `maximumCharge`，沿用发码时的本金。原有批次不受影响。买家没有设置扣款金额的入口。

## 上游接口约定

| 接口 | 用途 |
| --- | --- |
| `GET /redeem/site.json` | 返回环境标识 `mode` |
| `POST /api/v1/cdk/preview` | 预览持码人提交的 `code` |
| `POST /api/v1/cdk/redeem` | 核销一张卡密，返回 `state`、`orderId`，已完成时返回 `delivery` |
| `POST /api/v1/cdk/status` | 按原卡密补查 |
| `GET /openapi/v1/me` 和 `/plans` | 商家身份、限额与可售商品 |
| `GET /openapi/v1/cdks` 和 `/cdk-orders` | 分页查询本应用的卡密、核销订单 |
| `GET /openapi/v1/cdk-batches/{request}` | 只读查找当前密钥的发码批次摘要，响应不含完整卡密 |
| `POST /openapi/v1/cdks` 和 `/cdks/control` | 按商品报价发码及状态管理，请求头需携带 `Idempotency-Key` |

商家 API 请求由 Rust 服务端携带 Bearer 密钥发出。买家请求只转发卡密和可选的订单编号。接口根地址由服务端固定配置，禁用自动跳转。当前连接器接受 `local` 与 `sandbox` 环境的密钥。

## 许可

采用 [MIT License](LICENSE)。部署者负责自己配置的商品来源、授权、交付和数据保护。
