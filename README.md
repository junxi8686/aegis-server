# Aegis Server

自托管聊天系统的服务端。**零第三方依赖**，只需要 Node.js，一条命令就能跑起来。

配套客户端：[aegis-clients](https://github.com/junxi8686/aegis-clients) · 安装包在 [Releases](https://github.com/junxi8686/aegis-clients/releases/latest)

- 版本：**1.1**
- 运行环境：Node.js **24+**
- 占用：内存不到 200MB，数据就是几个 JSON 文件
- 协议：REST + WebSocket，客户端直接连，不需要中间层

---

## 一、五分钟部署

### 1. 准备机器

一台 1 核 1G 的 Linux 就行（阿里云、腾讯云、甲骨文、家里的树莓派都可以）。先装 Node.js 24：

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node -v    # 应该是 v24.x
```

### 2. 拿代码

```bash
git clone https://github.com/junxi8686/aegis-server.git
cd aegis-server
```

### 3. 先跑起来看看

```bash
node src/server.mjs --host 0.0.0.0 --port 8080 --data ./data
```

看到监听 8080 就成了。这时候用手机客户端加服务器地址 `http://你的IP:8080` 就能注册登录。

> 第一次注册的账号自动成为**服务器所有者（uid 1）**，拥有全部管理权限。所以先注册，别把地址发出去。

### 4. 换成开机自启

按 `Ctrl+C` 停掉，写一个 systemd 服务：

```bash
sudo mkdir -p /opt/aegis-server
sudo cp -r ./* /opt/aegis-server/
sudo useradd -r -s /sbin/nologin aegis 2>/dev/null || true
sudo chown -R aegis:aegis /opt/aegis-server
```

```bash
sudo tee /etc/systemd/system/aegis-server.service > /dev/null <<'EOF'
[Unit]
Description=Aegis Chat Server
After=network.target

[Service]
Type=simple
User=aegis
WorkingDirectory=/opt/aegis-server
ExecStart=/usr/bin/node /opt/aegis-server/src/server.mjs --host 0.0.0.0 --port 8080 --data /opt/aegis-server/data
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now aegis-server
sudo systemctl status aegis-server
```

数据都在 `/opt/aegis-server/data`，备份这个目录就等于备份全部。

### 5. 开 HTTPS

**推荐用 Caddy 自动申请证书**（有域名的话）：

```bash
sudo apt install -y caddy
sudo tee /etc/caddy/Caddyfile > /dev/null <<'EOF'
chat.example.com {
    reverse_proxy 127.0.0.1:8080
}
EOF
sudo systemctl reload caddy
```

域名解析到这台机器，证书 Caddy 自己续。客户端里填 `https://chat.example.com` 即可。

**没有域名**，就用服务端自带的 HTTPS（自签证书）：

```bash
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout /opt/aegis-server/tls/key.pem \
  -out /opt/aegis-server/tls/cert.pem \
  -subj "/CN=你的IP"
```

```bash
ExecStart=/usr/bin/node /opt/aegis-server/src/server.mjs \
  --host 0.0.0.0 --port 8080 \
  --https-port 8444 \
  --tls-cert /opt/aegis-server/tls/cert.pem \
  --tls-key  /opt/aegis-server/tls/key.pem \
  --data /opt/aegis-server/data
```

改完 `systemctl restart aegis-server`。客户端第一次连会提示证书不受信任，确认一次就记住。

---

## 二、日常运维

**看日志**

```bash
journalctl -u aegis-server -f
```

**升级**

```bash
cd /opt/aegis-server
sudo systemctl stop aegis-server
sudo tar czf ~/aegis-backup-$(date +%F).tar.gz data   # 升级前先备份
sudo git pull                                          # 或重新上传 src/
sudo systemctl start aegis-server
```

数据格式只做**加法**（新字段可选），老客户端连新版服务端不会坏；反过来新客户端连老服务端会自动降级。

**备份**

```bash
sudo tar czf ~/aegis-$(date +%F).tar.gz -C /opt/aegis-server data
```

`data/` 里是 `users.json`、`rooms.json`、`messages/`、`uploads/`，拷走就是完整备份，换机器解压即用。

**改端口 / 改保留天数**：改 systemd 里的启动参数，`--retention-days 30` 这类，然后 `daemon-reload && restart`。

---

## 三、这个服务端能做什么

- 账号与多设备：昵称+密码注册、数字 ID 登录、设备列表与撤销、注销账号
- 聊天：私聊 / 群聊 / 频道 / 全服公告，文字、图片、文件、语音、联系人名片，引用、转发、撤回、置顶、@所有人、已读回执、草稿同步
- 群管理：管理员、禁言（单人/全员）、踢人、转让群主、群公告、群名片、群投票、群文件 / 相册 / 语音、精华消息、入群审核
- 服务器：全服公告 / 停服公告 / 紧急公告、公告发布人、服务器管理员、转让服主、邀请入驻、低带宽模式、状态统计
- 传输：明文 HTTP 或 HTTPS（自带证书参数），断线重连按序号补洞

**加密方式**：普通房间由服务器保管密钥（换设备无缝，管理员在数据层面可见）；私密聊天是 1:1 端到端加密（客户端当前隐藏入口，改 `SECRET_CHAT_VISIBLE` / `E2EE_UI_VISIBLE` 可恢复）。

---

## 四、开发与测试

```bash
node test/smoke.mjs        # 2800+ 断言，跑在临时目录，不碰 data/
node test/https-smoke.mjs  # HTTPS 分支
```

接口清单与字段说明在 [docs/REFERENCE.md](docs/REFERENCE.md)，设计取舍在 [docs/](docs/)。

启动参数：

```
--host <地址>        监听地址（默认 127.0.0.1，对外要写 0.0.0.0）
--port <端口>        明文端口（默认 8080）
--https-port <端口>  额外开 HTTPS（默认 8443，需配合证书）
--tls-cert / --tls-key  证书与私钥路径
--data <目录>        数据目录（默认 ./data）
--retention-days <n> 消息保留天数
```

---

## 五、许可与版权

© 2026 **Vxcore** · 以 [AGPL-3.0](LICENSE) 授权 · QQ 490711920
