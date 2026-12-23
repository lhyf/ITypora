import postcss from 'postcss';
import valueParser from 'postcss-value-parser';
import selectorParser from 'postcss-selector-parser';

// Filesystem access is supplied by the host. No Node APIs run in the WebView.
export async function compileTheme(file, { load, resolve, embed }) {
  const warnings = new Set();
  async function compile(target, parents = []) {
    if (parents.includes(target) || parents.length > 12) throw new Error('主题包含循环或过深的 CSS 导入');
    const css = postcss.parse(await load(target), { from: undefined });
    const imports = [];
    css.walkAtRules('import', (rule) => imports.push(rule));
    for (const rule of imports) {
      const parsed = valueParser(rule.params);
      const first = parsed.nodes.find((node) => node.type !== 'space' && node.type !== 'comment');
      const reference = first?.type === 'function' && first.value.toLowerCase() === 'url'
        ? valueParser.stringify(first.nodes).replace(/^["']|["']$/g, '') : first?.value;
      if (!reference || /^(?:https?:)?\/\//i.test(reference)) {
        warnings.add('已跳过远程 @import；请将字体和 CSS 下载到主题文件夹后重新导入。');
        rule.remove(); continue;
      }
      const child = await compile(await resolve(reference, target), [...parents, target]);
      const media = rule.params.slice(first.sourceEndIndex).trim();
      if (/\b(layer|supports)\s*\(/.test(media)) throw new Error('此版本暂不支持带 layer/supports 的 @import');
      if (media) { const wrapper = postcss.atRule({ name: 'media', params: media }); wrapper.append(child.nodes); rule.replaceWith(wrapper); }
      else rule.replaceWith(...child.nodes);
    }
    const declarations = [];
    css.walkDecls((declaration) => declarations.push(declaration));
    for (const declaration of declarations) {
      const parsed = valueParser(declaration.value);
      const urls = [];
      parsed.walk((node) => { if (node.type === 'function' && node.value.toLowerCase() === 'url') urls.push(node); });
      for (const node of urls) {
        const reference = valueParser.stringify(node.nodes).replace(/^["']|["']$/g, '');
        if (reference.startsWith('data:') || reference.startsWith('#')) continue;
        let uri = 'data:,';
        if (/^(?:https?:)?\/\//i.test(reference)) warnings.add('已跳过远程字体或图片；主题使用本地资源时可完整离线加载。');
        else {
          uri = await embed(reference, target);
        }
        node.nodes = [{ type: 'string', quote: '"', value: uri }];
      }
      declaration.value = parsed.toString();
    }
    return css;
  }
  const css = await compile(file);
  css.walkRules((rule) => {
    if (rule.parent.type === 'atrule' && /keyframes$/i.test(rule.parent.name)) return;
    rule.selectors = rule.selectors.map((selector) => {
      const scoped = selectorParser((selectors) => {
        selectors.walkTags((node) => {
          if (node.value === 'html' || node.value === 'body') node.replaceWith(selectorParser.className({ value: 'editor-surface' }));
          // IR links and tight task text are spans; keep imported theme rules
          // applicable while preserving the theme's original specificity.
          else if (node.value === 'a') node.replaceWith(selectorParser().astSync(':is(a, :where(.vditor-ir__link, .itypora-reference-link))').first.first);
          else if (node.value === 'del') node.replaceWith(selectorParser().astSync(':is(del, s)').first.first);
          else if (node.value === 'p' && selector.includes('.task-list-done')) node.replaceWith(selectorParser().astSync(':is(p, :where(.itypora-task-content))').first.first);
        });
        selectors.walkPseudos((node) => { if (node.value === ':root') node.replaceWith(selectorParser.className({ value: 'editor-surface' })); });
        // Mermaid 11.16 prefixes sequence marker ids with the diagram id
        // (diagramXXX-arrowhead); themes target Typora's unprefixed ids.
        selectors.walkIds((node) => {
          if (['arrowhead', 'crosshead', 'filled-head', 'sequencenumber', 'computerIcon', 'databaseIcon', 'clockIcon'].includes(node.value)) {
            node.replaceWith(selectorParser().astSync(`:is(#${node.value}, [id$="-${node.value}"])`).first.first);
          }
        });
        selectors.walkClasses((node) => {
          const codeClasses = {
            'cm-s-inner': '.md-fences', 'cm-keyword': '.hljs-keyword', 'cm-def': '.hljs-title',
            'cm-variable': '.hljs-variable', 'cm-variable-2': '.hljs-params', 'cm-type': '.hljs-type',
            'cm-property': '.hljs-attr, .hljs-property', 'cm-string': '.hljs-string',
            'cm-number': '.hljs-number', 'cm-atom': '.hljs-literal', 'cm-comment': '.hljs-comment, .hljs-code',
            // Markdown mode tokens (CodeMirror header/strong/em/quote).
            'cm-header': '.hljs-section', 'cm-strong': '.hljs-strong', 'cm-em': '.hljs-emphasis', 'cm-quote': '.hljs-quote',
            'cm-operator': '.hljs-operator', 'cm-meta': '.hljs-meta', 'cm-builtin': '.hljs-built_in',
            'cm-tag': '.hljs-tag', 'cm-attribute': '.hljs-attribute', 'cm-error': '.hljs-error',
            'cm-positive': '.hljs-addition', 'cm-negative': '.hljs-deletion'
          };
          if (codeClasses[node.value]) {
            node.replaceWith(selectorParser().astSync(`:is(.${node.value}, ${codeClasses[node.value]})`).first.first);
            return;
          }
          if (node.value === 'task-list-item') {
            const combinator = node.next();
            if (combinator?.type === 'combinator' && combinator.value.trim() === '>' && combinator.next()?.value === 'input') {
              node.replaceWith(selectorParser().astSync(':is(.vditor-task, .vditor-task > :where(p))').first.first);
            } else node.value = 'vditor-task';
          }
          else if (node.value === 'task-list-done') node.replaceWith(...selectorParser().astSync('.vditor-task:where(:has(> input:checked, > p > input:checked))').first.nodes);
        });
      }).processSync(selector);
      // Collapse html body and keep document CSS from restyling application controls.
      const normalized = scoped.replace(/\.editor-surface\s+\.editor-surface/g, '.editor-surface');
      return normalized.startsWith('.editor-surface') ? normalized : `.editor-surface ${normalized}`;
    });
  });
  return { css: css.toString(), warnings: [...warnings] };
}
