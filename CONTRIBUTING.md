# 参与贡献

感谢你愿意改进 ITypora！提交 Issue 和 Pull Request 前请先阅读下面的约定。

## 报告问题

- 在 [Issues](https://github.com/lhyf/ITypora/issues) 中搜索是否已有相同问题。
- 使用 Bug 模板，写明系统及版本、ITypora 版本、编辑模式（即时渲染 / 所见即所得 / 源码）、所用主题，以及能复现问题的最小 Markdown 片段。
- 与 Typora 显示不一致的问题，最好附上两边的截图。
- 安全问题请不要公开提交，按 [SECURITY.md](SECURITY.md) 私下报告。

## 开发环境

需要 Node.js 22.12 或更高版本、Git、稳定版 Rust 和 [Tauri 2 平台依赖](https://v2.tauri.app/start/prerequisites/)。

```sh
git clone https://github.com/lhyf/ITypora.git
cd ITypora
npm ci
npm run desktop    # 构建并启动桌面版
```

`npm run build` 会先执行 `scripts/assets.mjs`，把 Vditor、MathJax 等离线资源复制到 `public/vendor/`（不纳入版本控制），再进行类型检查和 Vite 构建。

主要目录：

| 目录 | 内容 |
| --- | --- |
| `src-tauri/` | 原生窗口、菜单、文件、草稿、主题、图片和导出 |
| `electron/` | 旧版对照测试和图标工具 |
| `src/` | 渲染进程：编辑器挂载、渲染修饰（`rendering.ts`）、源码模式、导出（`export.ts`）、放大查看、样式 |
| `scripts/` | 资源准备、Vditor 构建时补丁（`vditor-patch.mjs`）、图标生成（`icon.mjs`） |
| `build/` | 应用图标：`icon.png`（Windows、Linux）和 `icon-mac.png`（macOS），由 `npm run icon` 从 `scripts/icon.mjs` 生成，同时更新窗口图标 `electron/icon.png` |
| `tests/` | Node 单元测试、Tauri 原生窗口测试及旧版对照测试 |
| `examples/` | 完整格式样本 `Markdown兼容性与显示测试.md`，大部分渲染测试以它为依据 |

## 代码约定

- 使用 TypeScript（渲染进程）和 CommonJS（主进程），与周围代码保持一致的命名、注释密度和写法。
- 用 `src/tauri.ts` 调用受限的 Rust 接口。文件对话框、拖放和文档状态按窗口隔离。保留页面 CSP、导航限制和最小化的 Tauri 权限。
- 主题资源仅纳入已选定的 8 个主题 CSS 及其依赖，保留主题说明和可用的字体许可证；不要加入 Typora 的程序代码或与主题无关的应用素材。
- 保存逻辑要保证“不修改就不改变文件”：未编辑的内容必须逐字节保留（见 `src/preserve.mjs` 和 `tests/save-preserve.mjs`）。

## 测试

提交前至少运行：

```sh
npm test
npm run build
```

修改了哪部分，就运行对应的集成测试（它们会打开真实窗口，运行期间请勿操作鼠标键盘）：

| 修改范围 | 测试 |
| --- | --- |
| 文件读写、模式切换、保存 | `node tests/desktop.mjs`、`node tests/save-preserve.mjs`、`node tests/open-file.mjs` |
| 渲染、主题、图表、公式 | `node tests/rendering.mjs`、`node tests/render-details.mjs`、`node tests/theme-rendering.mjs`、`node tests/bundled-themes.mjs` |
| 菜单与格式操作 | `node tests/formatting.mjs`、`node tests/table-dialog.mjs` |
| 源码模式 | `node tests/source-sync.mjs`、`node tests/code-editing.mjs` |
| 导出 | `node tests/export.mjs` |
| 图片路径 | `node tests/image-paths.mjs` |
| 放大查看 | `node tests/zoom-viewer.mjs` |
| 侧栏、偏好设置 | `node tests/sidebar.mjs`、`node tests/preferences.mjs` |

部分测试会用本机 Typora 的第三方主题 Matcha（`%APPDATA%/Typora/themes/matcha.css`、`matcha-dark.css`）与 Typora 对照：`rendering`、`theme-rendering`、`export`、`zoom-viewer` 没有该主题时跳过相关部分；`code-editing` 和 `render-details` 需要它。

集成测试也可以针对打包后的程序运行，例如 `node tests/export.mjs release/win-unpacked/ITypora.exe`。

## 提交 Pull Request

1. 从 `master` 新建分支，一个 PR 只做一件事。
2. 为修复或新功能补充测试；用户可见的变化写进 [CHANGELOG.md](CHANGELOG.md) 顶部的 `未发布` 小节（没有就新建 `## [Unreleased]`）。
3. 确认 GitHub Actions 在三个系统上都通过。
4. PR 描述中说明改了什么、为什么改、如何验证；界面变化请附截图。

## 发布新版本

发布由 GitHub Actions 自动完成（[`.github/workflows/build.yml`](.github/workflows/build.yml)），维护者只需：

1. 修改 `package.json` 的 `version`（例如 `0.4.1`），运行一次 `npm install --package-lock-only` 同步 `package-lock.json`。
2. 在 [CHANGELOG.md](CHANGELOG.md) 中把本次变化整理为 `## [0.4.1] - 日期` 小节，这段内容会成为 Release 说明。
3. 提交并推送到 `master`，等待 CI 通过。
4. 打标签并推送：

   ```sh
   git tag v0.4.1
   git push origin v0.4.1
   ```

5. Actions 会校验标签与 `package.json` 版本一致，在 Windows、macOS、Linux 上打包，然后创建名为 `ITypora v0.4.1` 的 Release 并附上全部安装包。标签中带 `-`（如 `v0.5.0-beta.1`）时标记为预发布。

如果某个系统打包失败，Release 不会创建；修复后删除并重新推送同名标签即可：

```sh
git tag -d v0.4.1
git push origin :refs/tags/v0.4.1
git tag v0.4.1
git push origin v0.4.1
```

### 代码签名（可选）

Windows 安装包未签名，macOS 使用临时签名。正式签名请参考 [Tauri 分发指南](https://v2.tauri.app/distribute/)。

## 许可证

提交的贡献将以本项目的 [MIT 许可证](LICENSE) 发布。
