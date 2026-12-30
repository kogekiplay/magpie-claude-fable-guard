# Magpie Claude Fable Guard

[English](README.md)

让 Magpie 自动对 Claude Pro 账号排除 Fable 模型。默认情况下，Max 和 Team 账号继续沿用原有路由。Magpie 继续按现有路由策略选择符合条件的账号。

从 **v0.1.1** 起，插件以 Magpie 网关请求 Hook 的形式在 Bun 宿主中运行。在**插件**页的**中间件 / 请求 Hook** 分类下可以找到 **Claude Fable Guard**。请求钩子保留原始请求体并立即返回，同步工作在后台进行。

插件可以和 Magpie 的 `reserve`、`ceiling` 路由策略一起使用。它先为各账号限定可用模型，Magpie 再按策略选择符合条件的账号。`moejs` 中间件的 `onAccount` 钩子只提供不透明的账号引用，缺少用户名和套餐字段。Bun 插件从本机额度接口读取这些字段，维护 Magpie 原生的账号模型列表。

## 安装

适用于 POSIX 系统。Magpie 需要支持 Bun 请求 Hook、按账号设置模型列表及本机额度和模型接口。插件运行时零外部依赖。通过 GitHub 轻量标签 `v0.1.1` 安装时执行以下命令。

```sh
magpie plugin add 'github:kogekiplay/magpie-claude-fable-guard#v0.1.1'
magpie plugin list
```

本地安装时，在仓库根目录执行以下命令。

```sh
magpie plugin add "$PWD"
magpie plugin on "$PWD"
magpie plugin list
```

Magpie 加载 Hook 时，如果已设置 `MAGPIE_ADDR` 且配置目录中存在 `plugins.json`，插件会立即同步一次，之后默认每 15 秒轮询。插件优先使用包含 `plugins.json` 的宿主工作目录，否则使用 `$XDG_CONFIG_HOME/magpie` 或 `~/.config/magpie`。

每次收到 Magpie 的 `onSignIn` 通知，插件都会立即触发后台同步。当前 Magpie 会在账号需要重新登录或登录即将到期时发出通知。未触发通知的登录、账号刷新以及新模型会在下一次轮询时同步。

插件从 `GET /v1/magpie/quotas?kept=1` 读取缓存额度，从 `GET /v1/models` 读取当前可用模型。网关地址取自宿主传入的 `MAGPIE_ADDR`，默认值为 `127.0.0.1:3425`。HTTP 请求仅发往本机回环地址，每个请求限时 3 秒，每个响应上限为 4 MiB。两个接口都需要允许本机客户端读取。

## 选项

在 Magpie 的**插件**页启用 **Claude Fable Guard** 后，点击旁边的**选项（Options）** 按钮即可编辑和保存 JSON 配置。插件每次同步都会读取已保存的选项。

下面的本地安装示例限制 Pro 套餐和一个额外账号，并为指定的 Pro 账号设置例外。通过 GitHub 安装时，将 Magpie 命令中的 `"$PWD"` 替换为 `magpie plugin list` 显示的插件名。

```sh
magpie plugin options "$PWD" '{"excludePlans":["pro"],"excludeAccounts":["limited@example.test"],"allowAccounts":["exception@example.test"]}'
```

| 选项 | 默认值 | 行为 |
| --- | --- | --- |
| `provider` | `"claude"` | 用于筛选额度记录和模型前缀的供应商 ID。 |
| `modelPatterns` | `["fable"]` | 匹配去掉供应商前缀的模型 ID 或额度窗口名称。支持忽略大小写的子串或 `/^claude-fable-/i` 形式的正则表达式，正则无效时按字面子串匹配。 |
| `allowAccounts` | `[]` | 这些账号豁免全部限制。 |
| `excludeAccounts` | `[]` | 这些账号在任何套餐下都受限。 |
| `excludePlans` | `["pro"]` | 限制指定套餐的账号。 |
| `requireFableWindow` | `false` | 额外限制已返回额度窗口列表且其中没有匹配项的账号。缺少窗口数据时跳过这条规则。 |
| `pollIntervalMs` | `15000` | 轮询间隔，取值范围为 2,000–300,000 毫秒。 |

账号和套餐名称先去掉首尾空格、转为小写，再精确匹配。账号规则按表中顺序判定。仅按账号配置限制时，将 `excludePlans` 设为 `[]`。

## 配置变更与恢复

插件将允许的模型 ID 写入 Magpie 的 `providers.json` 中的 `accountModels`，将完整模型列表写入 `accountModelsSeen`。Magpie 会自动重新加载配置。额度接口暂时漏掉某个账号时，插件保留该账号的列表。模型目录为空、全部匹配或全部未匹配时，插件暂停更新。

同目录的私有文件 `claude-fable-guard.state.json` 记录供应商、账号标识、模型列表和更新时间。插件只接管缺失或为空的列表。手动修改受管账号的模型选择或选择**全部模型**后，除非选择结果恰好等于新目标，否则插件会交还管理权。后续轮询和宿主重启都会保留这项决定，直到停用、移除、手动恢复或更换供应商。套餐升级或添加豁免时，插件会清除受管限制。

## 停用、移除和恢复

使用 `magpie plugin off "$PWD"` 停用插件，或用 `magpie plugin rm "$PWD"` 移除插件。运行中的 Bun 宿主会在下一次轮询和退出时检查注册信息，自动恢复仍与上次写入一致的模型选择。若宿主之前已经停止或在清理前退出，请在停用或移除后从仓库目录执行 `restore` 离线恢复。插件启用后的下一轮轮询可以再次应用限制。

在仓库根目录使用 Node.js 20+ 或 Bun 预览、同步和恢复。将 `config` 设为 Magpie 配置目录。CLI 默认使用当前目录。

```sh
config="${XDG_CONFIG_HOME:-$HOME/.config}/magpie"
node plugin.mjs status --dir "$config"
node plugin.mjs sync --dir "$config" --addr 127.0.0.1:3425 --dry-run
node plugin.mjs sync --dir "$config"
magpie plugin off "$PWD"
node plugin.mjs restore --dir "$config"
```

`status` 和 `sync --dry-run` 只读预览并输出汇总计数，都支持 `--addr`。缺少 `plugins.json` 或读取失败时返回 `unknown`。插件会合并网关请求期间在 GUI 中所做的修改。提交时检测到冲突会返回 `retry`，宿主在下一轮重试。

宿主和 CLI 通过配置目录中的 `claude-fable-guard.state.json.lock` 协调写入。锁的持有进程已经退出或锁已超过 60 秒时，插件会自动回收锁。新配置写入成功前，插件会同时保留变更前后的账号管理记录。

## 测试

在仓库根目录运行两个测试套件。测试使用临时目录和本机回环服务。

```sh
node --test test/*.test.mjs
bun test
```

采用 MIT 许可，详见 [LICENSE](LICENSE)。
