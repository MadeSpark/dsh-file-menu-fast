# dsh-file-menu-fast

修复 DSH 桌面版「文件右键菜单」偶发只剩「另存为…」并在顶部弹出
「操作失败，请重试」的问题。profile 级插件，不改 DSH 安装目录。

## 问题原因

文件右键菜单由多个 provider 组成。渲染进程的
@deepseek-ai/dsh-client-ui-context-menu 默认只给每个 provider
**1000 ms** 的准备时间；超时后会取消该 provider，清空它贡献的菜单项，
并显示 contextMenu.failed。

其中 open-in-app.file 会调用：

~~~text
paths.applications()
  -> Host session.workspacePathApplications()
    -> PowerShell + Add-Type + Windows 文件关联枚举
~~~

冷启动时这条链路可能接近或超过 1000 ms。超时后「用默认应用打开 /
在文件夹中显示 / 复制路径」一起消失，只剩 file-actions.file 的
「另存为…」，同时出现失败提示。

在 profile 的 cordis.patch.yml 给 ui-context-menu 写
resolutionTimeoutMs: 3000 不会生效：当前版本没有把 client plugin 的
config 传到浏览器 bundle，渲染端仍使用默认值 1000。

## 修复方式

插件同时提供 Host 和浏览器两半。

### Host：从源头消除冷查询等待

index.js 包住 SessionController.fileApplications，按文件扩展名缓存
关联应用列表：

- 缓存命中：立即返回。
- 冷查询：最多等 **350 ms**；超时先返回缓存或空列表，让菜单按时打开。
  原生查询继续在后台完成，供下一次右键使用。
- 非空结果缓存 **10 分钟**，空结果缓存 **5 秒**，失败后 **30 秒**内不重试，
  避免 PowerShell 重试风暴。单次原生查询超过 **20 秒**会被放弃并中止，
  防止一个挂起的 helper 永久卡住该扩展名。
- 启动时按顺序预热 .e、.txt、.md、.json。其中 .e 优先，以照顾
  易语言/LightMoe 工作流；其它扩展名在首次使用后自然进入缓存。
- 插件卸载或热重载时恢复原始方法；重复安装用引用计数保护，避免互相拆掉包装。

### 浏览器：兜底旧页面和异常挂起

client.js 再包一层 ctx.remote.session.workspacePathApplications：

- 冷调用最多等 **500 ms**，超时返回 { ok: true, value: [] }，
  保证 open-in-app.file 在 1000 ms provider 预算内结束。
- 只缓存非空成功结果，避免把 Host 的冷启动空结果永久缓存、导致
  「用默认应用打开」一直不出现；浏览器缓存同样保留 **10 分钟**，
  之后重新向 Host 取一次。
- 兼容 namespace 是普通对象、每次读取都重建、只暴露 getter 等几种 Remote 形态。
- 卸载时还原原方法。

Host 半解决新进程中的实际延迟；浏览器半覆盖「页面先加载、Host 插件未加载」
以及 RPC 挂起的情况。

## 安装

用 `plugin_manager` 的 `install_bundle` 指向本目录绝对路径即可；手工装的话：

- profile 依赖：~/.dsh/profiles/desktop/package.json
- profile bundle：dsh.profile.bundles 中的 @local/dsh-file-menu-fast
- 目录联接：~/.dsh/profiles/desktop/node_modules/@local/dsh-file-menu-fast

## 启用

Host 插件在 DSH 启动时构建插件图，**必须完整退出 DSH 再打开一次**；
只刷新网页不够。托盘图标也要退出。

启动后打开开发者工具 Console，正常应看到：

~~~text
@local/dsh-file-menu-fast: installed on remote.session (method patch)
~~~

如果看到的是 accessor fallback 或 does not allow patching，说明当前
Remote 形态不同；前者仍生效，后者需要检查 Console 报错。

## 验证菜单

1. 右键一个 .e 文件：菜单应包含「在文件夹中显示」「复制路径」等项，
   **不出现「操作失败，请重试」**。预热完成时「用默认应用打开」也直接可用。
2. 右键一个未预热的扩展名：第一次可能暂时没有「用默认应用打开」，但不应报错；
   再右键同类文件，该项应恢复。
3. 确认「另存为…」仍然存在且可用。
4. 点击「复制路径」「在文件夹中显示」「用默认应用打开」验证动作没有回归。

## 测试

在本目录分别运行（当前环境下两个测试文件一起传给 Node 会触发
spawn EPERM，分开运行即可）：

~~~powershell
node --test test/host.test.mjs
node --test test/client.test.mjs
~~~

当前结果：Host **13/13**，浏览器 **7/7**。

覆盖：

- Host 冷查询在 350 ms 预算内返回，后台继续预热；
- 扩展名大小写归一、无扩展名共用桶；
- 并发调用只发一个原生查询；
- 失败退避、挂起查询超时放弃、abort 后仍完成缓存、卸载还原、重复安装引用计数；
- 浏览器冷查询在 1000 ms 菜单预算内返回；
- Host 永不返回时仍在预算内兜底；
- 缓存命中零等待、10 分钟后重新查询、不同扩展名各自查询、namespace 重建兼容、dispose 还原。

## 回滚

~~~powershell
powershell -NoProfile -ExecutionPolicy Bypass -File rollback.ps1
~~~

脚本只删除本插件的 junction、依赖和 bundle 条目，不覆盖 profile 的其它改动。
回滚后同样需要完整重启 DSH。

## 边界

本插件针对已经定位到的 workspacePathApplications 冷查询超时。
如果完整重启后仍然弹提示，说明还有另一条 provider（例如
workspaceFiles.stat）在 1000 ms 内没有完成；此时保留 Console 日志，
再针对那条链路处理，而不是继续加大全局超时。
