/* Offline Markdown only. No raw HTML, scripts, remote images or renderer Node access.
 * 2026-11-13：接入 KaTeX（公式）/ Mermaid（图表）/ DOMPurify（净化），vendor 取自 PR #11 的离线套件。
 */
;(function (root) {
  'use strict'
  const md = root.markdownit({ html: false, linkify: true, breaks: true, maxNesting: 40 })
  const originalValidate = md.validateLink.bind(md)
  md.validateLink = (url) => /^(https?:\/\/|mailto:)/i.test(url) && originalValidate(url)
  md.renderer.rules.image = (tokens, index) => '<span class="md-image-alt">' + md.utils.escapeHtml(tokens[index].content || '') + '</span>'
  md.renderer.rules.table_open = () => '<div class="md-table"><table>\n'
  md.renderer.rules.table_close = () => '</table></div>\n'

  /* Mermaid 代码块 → 占位 div（渲染后由 mermaid.run 处理）；其余代码块保持 pre>code */
  md.renderer.rules.fence = (tokens, index) => {
    const token = tokens[index]
    const lang = (token.info || '').trim().split(/\s+/)[0].toLowerCase()
    if (lang === 'mermaid') {
      return '<div class="mermaid-dg" data-src="' + md.utils.escapeHtml(token.content) + '">' +
        md.utils.escapeHtml(token.content) + '</div>\n'
    }
    return '<pre><code>' + md.utils.escapeHtml(token.content) + '</code></pre>\n'
  }

  const openLink = md.renderer.rules.link_open || ((tokens, index, options, env, self) => self.renderToken(tokens, index, options))
  md.renderer.rules.link_open = (tokens, index, options, env, self) => {
    tokens[index].attrSet('rel', 'noopener noreferrer')
    return openLink(tokens, index, options, env, self)
  }

  let mermaidReady = false
  function ensureMermaid() {
    if (mermaidReady || !root.mermaid) return
    mermaidReady = true
    try {
      root.mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'strict', fontFamily: 'inherit' })
    } catch (e) { /* 初始化失败：保留源码文本 */ }
  }

  function render(element, text) {
    const src = String(text || '')
    const maths = []
    /* ① 公式先抽成占位符（块级 $$..$$ / 行内 $..$），避免被 markdown 解析破坏 */
    const pre = src
      .replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => { maths.push({ tex, display: true }); return '\u0000M' + (maths.length - 1) + '\u0000' })
      .replace(/(^|[^\\$])\$([^$\n]+?)\$/g, (_, before, tex) => {
        maths.push({ tex, display: false })
        return before + '\u0000M' + (maths.length - 1) + '\u0000'
      })

    let html = md.render(pre)

    /* ② 净化（DOMPurify）；保留 mermaid 容器上的 data-src */
    if (root.DOMPurify && root.DOMPurify.sanitize) {
      html = root.DOMPurify.sanitize(html, { ADD_ATTR: ['data-src'] })
    }

    /* ③ 还原公式（KaTeX 自己转义；失败退回纯文本） */
    html = html.replace(/\u0000M(\d+)\u0000/g, (_, idx) => {
      const item = maths[Number(idx)]
      if (!item) return ''
      if (!root.katex) return item.tex
      try {
        return root.katex.renderToString(item.tex, { throwOnError: false, displayMode: item.display })
      } catch (e) {
        return item.tex
      }
    })

    const template = document.createElement('template')
    template.innerHTML = html
    element.replaceChildren(template.content)

    /* ④ Mermaid 图表：异步渲染（失败保留源码文本并标红，不静默吞掉） */
    const diagrams = element.querySelectorAll('.mermaid-dg')
    if (diagrams.length && root.mermaid) {
      ensureMermaid()
      const nodes = Array.prototype.slice.call(diagrams)
      try {
        const p = root.mermaid.run({ nodes })
        if (p && p.catch) p.catch(() => { for (const node of nodes) node.classList.add('mermaid-error') })
      } catch (e) {
        for (const node of nodes) node.classList.add('mermaid-error')
      }
    }

    /* ⑤ 任务列表复选框 */
    for (const li of element.querySelectorAll('li')) {
      const first = li.firstElementChild && li.firstElementChild.tagName === 'P' ? li.firstElementChild : li
      const node = first.firstChild
      const match = node && node.nodeType === 3 && /^\[([ xX])\]\s+/.exec(node.textContent)
      if (!match) continue
      node.textContent = node.textContent.slice(match[0].length)
      const input = document.createElement('input')
      input.type = 'checkbox'; input.checked = match[1].toLowerCase() === 'x'; input.disabled = true
      input.setAttribute('aria-label', li.textContent)
      first.insertBefore(input, node)
    }
  }

  root.AKDMarkdown = { render }
})(globalThis)
