# Magpie Claude Fable Guard

[English](README.md)

让 Magpie 自动对 Claude Pro 账号排除 Fable 模型。默认情况下，Max 和 Team 账号继续沿用原有路由。插件在下次轮询时同步新模型和新账号，Magpie 继续按现有路由策略选择符合条件的账号。

## 本地安装

适用于 POSIX 系统。Magpie 需要支持 Bun 插件宿主、按账号设置模型列表及本机额度和模型接口。插件运行时零外部依赖。在仓库根目录执行以下命令。

```sh
magpie plugin add "$PWD"
magpie plugin on "$PWD"
magpie plugin list
```

插件启动后立即同步一次，默认每 15 秒轮询。它从 `GET /v1/magpie/quotas?kept=1` 读取缓存额度，从 `GET /v1/models` 读取当前可用模型。网关地址取自宿主传入的 `MAGPIE_ADDR`，默认值为 `127.0.0.1:3425`。HTTP 请求仅发往本机回环地址，每个请求限时 3 秒，每个响应上限为 4 MiB。两个接口都需要允许本机客户端读取。

## 选项

下面的命令限制 Pro 套餐和一个额外账号，并为指定的 Pro 账号设置例外。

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

同目录的私有文件 `claude-fable-guard.state.json` 记录供应商、账号标识、模型列表和更新时间。插件只接管缺失或为空的列表。手动修改受管账号的模型选择后，除非修改结果恰好等于新目标，否则插件会交还管理权。套餐升级或添加豁免时，插件会清除受管限制。停用或移除插件时，只清除与记录一致的模型选择。全部账号解除管理后，状态文件会自动删除。

在仓库根目录使用 Node.js 20+ 或 Bun 预览、同步和恢复。将 `config` 设为 Magpie 配置目录。CLI 默认使用当前目录。

```sh
config="${XDG_CONFIG_HOME:-$HOME/.config}/magpie"
node plugin.mjs status --dir "$config"
node plugin.mjs sync --dir "$config" --addr 127.0.0.1:3425 --dry-run
node plugin.mjs sync --dir "$config"
magpie plugin off "$PWD"
node plugin.mjs restore --dir "$config"
```

`status` 和 `sync --dry-run` 只读预览并输出汇总计数，都支持 `--addr`。缺少 `plugins.json` 或读取失败时返回 `unknown`。检测到并发修改时返回 `retry`，宿主会在下一轮重试。如果 Magpie 在清理前已退出，移除插件后仍可用 `restore` 离线恢复。手动恢复前先停用插件，以免下轮轮询再次应用限制。

宿主和 CLI 通过配置目录中的 `claude-fable-guard.state.json.lock` 协调写入。写入期间强制结束进程可能留下该文件。若中断后持续返回 `retry`，请先停止宿主和所有 CLI 同步操作，移除残留的锁文件，再用 `status` 预览变更。

## 测试

在仓库根目录运行两个测试套件。测试使用临时目录和本机回环服务。

```sh
node --test test/*.test.mjs
bun test
```

采用 MIT 许可，详见 [LICENSE](LICENSE)。
