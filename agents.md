# 开发规范

## 项目定位

这是一个 Chrome Manifest V3 扩展，用于读取 eBird checklist CSV，将鸟种名按郑光美《中国鸟类分类与分布名录》第 4 版数据转换为中国观鸟记录中心可上传的 XLS，并可辅助填写记录中心时间字段、上传文件。

核心流程：

1. `js/background.js` 根据 eBird `subID` 下载 checklist CSV。
2. 解析 eBird 鸟种、数量、日期、时间、地点等字段。
3. 使用 `data/zheng4.csv` 进行郑四中文名/拉丁名匹配，使用 `data/exception.csv` 处理少量例外分类映射。
4. `js/sidepanel.js` 在侧边栏展示匹配结果，支持人工修订、移除、导出 XLS 或注入 birdreport.cn 页面上传。

## 代码结构

- `manifest.json`：扩展权限、side panel、后台 service worker 和资源暴露配置。
- `sidepanel.html`：侧边栏 DOM、样式和脚本引用。
- `js/background.js`：CSV 下载、解析、物种匹配、数据缓存和消息处理。
- `js/sidepanel.js`：标签页扫描、结果渲染、人工修订、XLS 导出、记录中心页面注入。
- `js/lib/`：本地第三方库，当前主要使用 SheetJS 生成 `.xls`。
- `data/zheng4.csv`：郑四鸟名基础表，列为 `中文名,拉丁名`。
- `data/exception.csv`：eBird 与郑四拉丁名差异的例外表，列为 `ebirdCN,ebirdLatin,zhengLatin`。

## 开发方式

- 本项目无打包流程、无依赖安装脚本；直接修改静态文件并在 Chrome 扩展页以“加载已解压的扩展程序”方式调试。
- 修改扩展代码后，需要在 `chrome://extensions` 重新加载扩展，并重新打开或刷新侧边栏。
- 涉及 eBird 下载时，需要浏览器中已登录 eBird，且清单 URL 形如 `https://ebird.org/checklist/S123456789`。
- 涉及自动上传时，需要先在当前 Chrome 窗口打开中国观鸟记录中心创建记录页面。

## 编码约定

- 优先保持原生 JavaScript、HTML、CSS，不引入构建工具或新框架。
- 保持 Manifest V3 权限最小化；新增 host permission 或 scripting 注入前必须说明原因。
- `background.js` 负责数据获取、解析、匹配和缓存；`sidepanel.js` 负责用户交互、渲染、导出和页面注入。
- 修改 CSV 解析、物种匹配、日期时间解析时，要兼容繁体、简体和英文 eBird CSV 表头。
- 物种匹配逻辑应保持“先拉丁名、后中文名、最后例外表”的主流程；改变匹配优先级时必须同步更新 UI 说明和流程图。
- UI 文案以简体中文为主；鸟名、拉丁名和 CSV 表头应保持原始语义，不做随意翻译。
- 生成 XLS 时保持中国观鸟记录中心需要的两列：`中文名`、`数量`；`X` 数量按当前逻辑导出为 `1`。
- 不要编辑 `js/lib/` 中的压缩第三方库，除非是在明确升级依赖。
- 不提交 `.DS_Store`、临时导出文件或浏览器生成的本地状态文件。

## 验证清单

每次功能改动后至少手动验证：

1. 侧边栏能列出当前窗口中的 eBird checklist 标签页。
2. 点击“转换”后能下载 CSV 并展示匹配结果。
3. 绿色、黄色、红色、蓝色匹配状态符合预期。
4. “修订”“撤销”“移除/恢复”会正确影响可导出数量。
5. “导出为 XLS”生成的文件名和表格列正确。
6. 涉及上传流程时，验证时间填写、跳转导入页和 XLS 上传控件注入均可用。

## 数据维护

- `data/zheng4.csv` 应保持 UTF-8 CSV，第一行为 `中文名,拉丁名`。
- `data/exception.csv` 只放确有必要的 eBird/郑四分类差异映射，不作为通用别名表。
- 新增例外前，优先确认是否可以通过郑四中文名或拉丁名前两个词正常匹配。
- 修改数据后，至少用包含相关鸟种的 eBird 清单手动跑通转换和导出。
