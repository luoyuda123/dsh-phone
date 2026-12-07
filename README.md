# dsh-phone

**DSH 右侧栏里的一台手机。** 点会话右上角的「手机」，侧栏里就出现一台能点、能打字、能装 APK 的安卓机；
雷电模拟器（LDPlayer 9）在后台无窗口跑着，你看到的就是这台机器本身，不是"某个投屏插件的设备列表"。

![手机在 DSH 右侧栏](docs/shot.png)

---

## 这不是"投屏查看器"

之前那版是把雷电登记进别人的 scrcpy 菜单，侧栏里是别人插件的一张面板——壳是别人的，设备是"连上去的"。

这版反过来了：

- **面板是自己的**：`client/` 在右侧栏注册自己的标签页，`web/` 是这台手机的界面（外框、状态栏、导航、工具栏）。
- **服务是自己的**：`lib/` 自己起 `http://127.0.0.1:39571` 与 `ws://…/ws`，不依赖 `dsh-scrcpy-core`，也不出现在「scrcpy 菜单」里。
- **设备是"开机"出来的**：点「开机」= `ldconsole launch` + 等 `sys.boot_completed` + 起 scrcpy-server，全程没有雷电窗口。

引擎仍然是雷电的 Android（本机唯一能跑满帧的引擎）。真要用 Google 官方模拟器，需要开 Windows Hypervisor Platform 并重启，和雷电的 VirtualBox 会打架，系统镜像还要另外下 2–3 GB，所以没走那条路。

---

## 能干什么

| | |
|---|---|
| **一台手机** | 侧栏标签页里就是完整画面：手机外框、刘海、导航栏，按容器等比缩放 |
| **开机 / 切换** | 没启动的实例点一下就 `ldconsole launch`，等开机完成自动出画（首次 30–60 秒）；多实例在一个弹层里切 |
| **点、拖、滑** | 鼠标按下/移动/抬起 = 真触摸事件（走 scrcpy control 通道，不是 `input tap` 轮询） |
| **键盘直输** | 打开「键盘」开关，电脑输入法候选词留在电脑，确认后的字进手机；退格/回车/Esc 都发 |
| **装 APK** | 工具栏「安装」，选 `.apk` 直接 `adb install -r`，装完弹提示 |
| **截图** | 存到 `图片\dsh-phone\shot-<时间>.png`，面板里提示路径 |
| **重连** | 画面卡住时点一下，停流→重起，不用退出面板 |
| **断开画面** | 只停投屏，模拟器继续在后台跑（省 CPU，回来点一下就接上） |

---

## 环境要求

- Windows 10/11，**DSH >= 0.2.1**
- **雷电模拟器 9**（LDPlayer 9；5/4 未实测）
- `adb`：优先 Android SDK 的 platform-tools（雷电自带的版本旧，只作兜底）
- 雷电设置里 **ADB 调试** 打开（默认就是开的）

---

## 安装

把包放进 profile 的 `node_modules`，并在 `package.json` 里登记：

```json
{
  "dependencies": { "dsh-phone": "file:E:/dsh-plugins/dsh-phone" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "...", "dsh-phone"] } }
}
```

`cordis.patch.yml` 只插自己这一行（同 id 插两次会让 DSH 起不来）。
装完**完全退出 DSH 再打开**（宿主半区改动只有重启才生效）。

---

## 用法

1. 会话右上角点 **手机**（或侧栏里的「手机」标签页）→ 面板加载，自动接上最近用过的那台实例
2. 实例没开机 → 点「开机」，看着进度走完就是桌面
3. 顶部芯片点开可以 **切换实例 / 刷新 / 断开画面**
4. 底部：返回、主页、多任务 ｜ 重连、键盘、装 APK、音量±、电源
5. 设置（右上角齿轮）里可以填雷电安装目录；留空自动检测

---

## 它怎么接起来的

```
DSH 主进程（lib/index.js）
  ├─ http://127.0.0.1:39571/      → web/ 里的手机页面
  ├─ ws://127.0.0.1:39571/ws      → 画面（裸 H.264 annex-B）+ 触控/按键/命令
  ├─ 雷电：ldconsole list2 / launch，adb 5555+2×index，机型对不上时扫 adb 兜底
  └─ scrcpy-server 4.1：adb push → app_process → 视频/控制两条 adb forward

DSH 渲染进程（client/client.js）
  ├─ 注册 sidebarRightTabs: dsh-phone-pane（标题「手机」）
  ├─ 面板内容 = iframe → http://127.0.0.1:39571/
  └─ 会话右上角「手机」按钮 → sidebarRight.openTab('dsh-phone-pane')
```

画面在浏览器里用 **WebCodecs** 解：每个 WS 二进制消息是一个 annex-B 访问单元，SPS/PPS 单独一包先到，
顺着 `VideoDecoder` 画到 canvas；坐标按 canvas 实际显示尺寸换算成设备像素再发回去。

```
dsh-phone/
├── package.json            # dsh.bundle.patch + dsh.client
├── cordis.patch.yml        # 只插自己
├── lib/index.js            # 宿主：实例、adb、scrcpy、WS、截图、装 APK
├── client/client.js        # 渲染层：侧栏标签页 + 顶栏按钮
├── web/                    # 手机界面（index.html / phone.css / phone.js）
├── resources/scrcpy-server-v4.1
├── docs/shot.png
├── icon.svg
├── LICENSE                 # MIT
└── THIRD_PARTY_NOTICES.md
```

---

## 已知限制

- **引擎是雷电**：换 Google 官方模拟器要动 Hyper-V，和雷电冲突，没做
- **没声音**（`audio=false`）
- **旋转**：雷电的显示方向是实例配置固定的，`settings put user_rotation` 不改画面，所以没做旋转按钮
- 冷启动要等系统起来（30–60 秒，取决于机器和镜像）
- 雷电是 Android 9 的软件编码器，1080p 原画 60fps 吃 CPU，默认 1/2 · 60
- 侧栏很窄时手机按高度缩放，画面会小一圈（等比，不裁切）

---

## 许可

MIT。随包分发的 `resources/scrcpy-server-v4.1` 来自 [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy)（Apache-2.0）；
WS 分帧 / UHID 键盘 / scrcpy 包解析等协议层改写自 [`@nszzj/dsh-android-scrcpy`](https://github.com/ns-zzj/dsh-android-scrcpy)（MIT）。
完整许可见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
