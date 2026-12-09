# Pinbox

在浏览器中加密文件或文本，生成保留 24 或 48 小时的链接。发件人使用邮箱验证码登录，收件人打开链接即可读取或下载。创建分享后也可生成 6 位数字分享码，把链接发送到另一台电脑。

## Docker 部署

    mkdir pinbox && cd pinbox
    curl -fsSLO https://raw.githubusercontent.com/wyh/pinbox/main/run.sh
    curl -fsSL https://raw.githubusercontent.com/wyh/pinbox/main/.env.example -o .env
    chmod 600 .env

1. 在 Cloudflare 创建私有 R2 桶，生成只对该桶有对象读写权限的凭据。在桶的生命周期设置里添加两条删除规则，前缀 24h/ 保留 1 天，前缀 48h/ 保留 2 天。私有桶模式下，应用会在链接到期时停止提供对象，R2 随后清理密文。
2. 在 Resend 验证发件域名，创建仅用于发信的 API key。在 .env 填好 R2 信息、Resend 信息和对外 HTTPS 地址 APP_ORIGIN。
3. 执行 sh run.sh。将 HTTPS 反向代理指向 127.0.0.1:8080。本地可用 APP_ORIGIN=http://localhost:8080 测试。

脚本默认拉取 ghcr.io/wyh/pinbox:latest，将 SQLite 保存在 pinbox-data Docker 数据卷，再次执行可更新镜像。HOST_PORT、CONTAINER_NAME、DATA_VOLUME 和 IMAGE 可通过 shell 环境变量调整。

配置 TRUST_PROXY=1 前，确认反向代理会在 X-Forwarded-For 末尾追加真实连接 IP。默认按服务收到的连接地址限频。代理在单独容器中时，可用 BIND_ADDRESS 调整监听地址，并在网络层限制源站访问。

## 可选：浏览器直读 R2

给 Pinbox 专用桶绑定一个独立的 R2 Custom Domain，例如 file.example.com。公开读取适用于整个桶，请只放 Pinbox 生成的密文。在桶的 Settings → CORS Policy 加入：

```json
[
  {
    "AllowedOrigins": ["https://pinbox.example.com"],
    "AllowedMethods": ["GET"]
  }
]
```

AllowedOrigins 填你的 APP_ORIGIN。在 .env 加上 R2_PUBLIC_ORIGIN=https://file.example.com（只填协议和域名），再执行 sh run.sh。上传继续通过 Pinbox 使用 R2 S3 凭据，下载密文由浏览器直接请求自定义域名。页面显示约 24 或 48 小时，实际删除由 R2 生命周期决定。文件域名建议设置缓存绕过，避免 R2 对象删除后仍能从边缘缓存读取。

## 跨设备配对

1. 发送端创建分享，点「创建分享码」。保持窗口打开，等页面提示链接已发送。
2. 接收端打开同一站点的「接收分享」，输入 6 位数字。配对后链接会自动打开。

分享码仅用于加入配对，60 秒内有效，第一台输对码的设备会收到链接。每个 IP 每分钟可尝试 10 次，全站每分钟 100 次。发送窗口关闭时会通知服务端取消。如果关闭通知因断网等原因未送达，服务端会在收不到发送端轮询后最多约 10 秒停用未投递的会话。

接收端在浏览器生成临时密钥，服务端通过 HTTP 轮询转发公钥和加密后的链接。配对后保留最多 5 分钟，接收端确认解密后清除暂存的密文。旧版 8 位取件码入口已停用，原始分享链接仍可继续使用。

从 temporary-share 升级时，run.sh 会识别旧容器及数据卷并继续使用，原有链接可继续访问。使用自定义容器名或卷的部署，继续指定相同的环境变量。

## 默认限制

- 每个邮箱账号每天 10 次分享，按 UTC 日期重置。
- 单个文本或文件最多 10 MiB，可通过 MAX_UPLOAD_BYTES 调整，最高 50 MiB。
- 验证码 10 分钟有效、最多尝试 5 次。发信按邮箱、IP 和全站数量限频，全站默认滚动 24 小时 75 封。
- 采用单实例 Docker 部署，账号、会话、限额和分享记录都保存在 SQLite。

浏览器用 AES-GCM 加密内容和文件名，密钥放在 URL 的 # 后。持有完整链接的人可以读取内容。到期以前已经复制或下载的内容仍可保留。

MIT License
