# 修复只读 CLI 静默忽略未知参数

当前 CLI 只在 install、uninstall、init 和 check 分支调用 `validateOptions`。doctor、list、version、show、guide、lock-status 等分支直接读取需要的参数，因此拼写错误的选项会被解析后丢弃，命令仍返回成功。

修复方案是在共享 CLI 入口为这些分支补充各自的允许值选项和 `json` 标志校验。保留现有命令行为和输出格式，只让未知选项返回 `UNKNOWN_OPTION`，并在 CLI 测试中覆盖 doctor、list、show 及公共 json 参数。

数据库无影响。改动只涉及 CLI 参数校验和 CLI 回归测试。
