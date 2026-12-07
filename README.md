# dsh-ldplayer-scrcpy

**DSH 的雷电模拟器 provider** —— 把雷电模拟器（LDPlayer）的实例接进 DSH 右侧栏：
看见画面、点得动、键盘能直接打字，AI 也能截图 / 读控件 / 点按。

> 界面、AI 工具、设备与焦点、权限门禁都在 [`@nszzj/dsh-scrcpy-core`](https://github.com/ns-zzj/dsh-scrcpy-core) 里；
> 本包只负责「雷电实例怎么发现、怎么启动、怎么连、怎么出画面」。
> 装 **core + 本包** 两个，手机（安卓/鸿蒙）与雷电可以同时开着，各占一个侧栏标签页。

![雷电模拟器在 DSH 右侧栏里](docs/screenshot.png)

> 实机截屏：菜单里多了「雷电」组（ld-0 / ld-1 / ld-2），点「启动」后画面直接进右侧栏标签页 `投屏 · ld-0`，
> 面板显示 `已连接 · 256 帧 / 3.1 MB`，雷电自己的窗口全程没露头。

---

## 为什么是投屏，而不是把雷电窗口塞进侧栏

DSH 的右侧栏是网页（Electron 渲染层），**塞不进一个原生 Windows 窗口**。
所以这里走的是和手机投屏同一条路：把模拟器的 Android 画面用 `scrcpy-server` 编成 H.264，
推进侧栏里的解码面板；鼠标点按 = 触摸，键盘 = 设备的外接键盘。

好处是：雷电窗口可以最小化甚至被挡住，侧栏里的画面照样能操作；多个实例可以并排开。

---

## 能干什么

| | |
|---|---|
| **实例一张表** | `ldconsole list2` 发现全部实例：名字、分辨率、DPI、是否在跑；**没启动的也会列出来** |
| **点「启动」就开机** | 点未启动实例的「启动」，插件替你 `ldconsole launch --index N`，等 `sys.boot_completed` 后自动投屏（首次冷启动约 10–60 秒） |
| **多开** | 每个实例独立 adb 串号、独立隧道端口、独立侧栏标签页；同时开几个互不打架 |
| **点按 / 滑动** | 鼠标点、拖 = 真实触摸事件（走 scrcpy control 通道，不是 `input tap` 轮询） |
| **电脑键盘直输** | UHID 虚拟外接键盘：电脑输入法的候选词留在电脑，确认后的文字进模拟器；退格/回车/方向键都发 |
| **给 AI 用** | core 提供的 `scrcpy_screenshot` / `scrcpy_locate` / `scrcpy_tap` / `scrcpy_input` 等工具，权限四项 × 三态 |
| **画质** | 有线（本地）1/2·60fps 默认，可调原画 / 120fps；切走自动暂停、回来补 GOP 立刻出画 |

---

## 环境要求

- Windows 10/11，**DSH >= 0.2.1**
- **雷电模拟器 9**（LDPlayer 9；5/4 理论上同名命令也能用，未实测）
- **`dsh-scrcpy-core`**（不装它本包不激活）
- `adb`：优先用 Android SDK 的 platform-tools（雷电自带的 adb 版本旧，只作兜底）
- 雷电设置里 **ADB 调试** 打开（默认就是开的）

---

## 安装

### 插件面板（推荐）

1. 先装 `@nszzj/dsh-scrcpy-core`
2. 再装 `dsh-ldplayer-scrcpy`（npm 包名 / `.tgz` / `github:` 规格都行）
3. **完全退出 DSH 再打开**（宿主半区改动只有重启才生效）

### 本地目录（开发用）

把本仓库放进 profile 的 `node_modules`，再把包名加进 `package.json` 的 `dsh.profile.bundles`：

```json
{
  "dependencies": { "dsh-ldplayer-scrcpy": "file:E:/dsh-plugins/dsh-ldplayer-scrcpy" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "...", "dsh-ldplayer-scrcpy"] } }
}
```

`cordis.patch.yml` 会插自己那一行（**只插自己**，别和 core 抢 id）。

---

## 用法

1. DSH 的「投屏」（有的版本叫「scrcpy 菜单」）→ 展开菜单，会多出一组 **雷电**：
   - 绿色点 = 已连接；灰色点 = 实例没启动
   - 没启动的实例点 **启动**；已连接的实例点 **投屏** 打开侧栏标签页
2. 侧栏里就是雷电的画面：点、拖、滚轮都行
3. 底部「键盘输入」开关打开、点一下画面 → 电脑键盘直接往模拟器里打字
4. 「设置」里配 AI 权限（截图 / 控制 / 按键 / 输入，各自 禁止 / 每次确认 / 无需确认）

> 雷电自己的窗口不用关，最小化也不影响投屏；**不要**在雷电里改分辨率/DPI 后不重启，
> 中途换档需要断开重连（scrcpy 的限制）。

---

## 连接设置

| 字段 | 说明 |
|---|---|
| **雷电安装目录** | 留空 = 自动检测：注册表卸载项 `leidian9` → `LDPLAYER_PATH` → `ldconsole.exe` 所在目录 → 常见安装路径（`C:\LDPlayer\LDPlayer9`、`D:\leidian\LDPlayer9` …） |
| **adb 路径** | 留空 = 自动检测：`adbPath` 配置 → `ADB` 环境变量 → Android SDK `platform-tools` → 雷电自带 `adb.exe` → `PATH` |
| **画面四件套** | 有线（本地模拟器按有线算）：缩放 `1 / 1/2 / 1/3 / 1/4`、帧率 `120 / 90 / 60 / 30 / 15` |

配置文件写在 `%USERPROFILE%\.dsh\dsh-ldplayer-scrcpy.json`。

---

## 实例 ↔ adb 端口怎么对上的

雷电 9 的实例按序号占端口：**0 号 = `127.0.0.1:5555`，1 号 = `5557`，2 号 = `5559`**（步长 2）。

插件先用这个公式连；连上后拿 `getprop ro.product.model` 和实例配置里的
`propertySettings.phoneModel`（`vms/config/leidianN.config`）对一下，
**对不上就扫一遍本机 adb 设备、按机型换到正确的串号**——所以手动改过端口/机型也能用。

---

## 已知限制

- **只认一个雷电安装**（优先 9；多版本共存时只列注册表/常见路径命中的那个）
- **没有声音**（`audio=false`；模拟器自己的窗口还有声音）
- **投屏是变化驱动**：画面完全静止时帧计数不涨是正常的
- 首次冷启动要等系统起来（10–60 秒，取决于机器和镜像）
- 雷电是 Android 9 的软件编码器（`OMX.google.h264.encoder`），1080p 原画 + 120fps 会吃 CPU，建议 1/2 · 60
- UHID 键盘需要模拟器 Android 9+ 且 `/dev/uhid` 可写（雷电 9 默认满足；不满足时面板会显示「键盘未接管」，文字注入仍可用）
- `Ctrl+C` 取设备剪贴板：AOSP 没实现 `cmd clipboard`，雷电上会静默失败

---

## 开发

```
dsh-ldplayer-scrcpy/
├── package.json           # dsh.bundle.patch（本包是 bundle 层）
├── cordis.patch.yml       # 只插自己那一行
├── lib/index.js           # 宿主半区：实例发现 / adb / 起流 / 注入 / 配置
├── resources/scrcpy-server-v4.1
├── icon.svg
├── README.md
├── LICENSE                # MIT
└── THIRD_PARTY_NOTICES.md # scrcpy-server (Apache-2.0) + 协议层改写来源 (MIT)
```

改完 `lib/index.js` 要**完全退出 DSH 再开**；构建戳 `PROVIDER_BUILD` 会显示在「连接设置」按钮行左边，
用于确认跑的是不是新包。

## 许可

MIT。随包分发的 `resources/scrcpy-server-v4.1` 来自 [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy)（Apache-2.0）；
投屏协议层改写自 [`@nszzj/dsh-android-scrcpy`](https://github.com/ns-zzj/dsh-android-scrcpy)（MIT）。
完整许可见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
