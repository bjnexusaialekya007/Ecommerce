import type { SeoRenderOutput } from '../../src/seo/render';

const attr = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const text = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** JSON for a <script> block: no character that could end the tag or start HTML, whatever the owner typed into a product. */
const ld = (o: unknown): string => JSON.stringify(o).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

/**
 * Put the page-specific head and the plain-HTML facts into the SPA shell. The shell's own default
 * title/description/social/canonical/robots tags are removed first so each appears exactly once.
 */
export function injectSeo(shell: string, out: SeoRenderOutput): string {
  const tags = [
    `<title>${text(out.head.title)}</title>`,
    `<meta name="description" content="${attr(out.head.description)}" />`,
    `<meta name="robots" content="${attr(out.head.robots)}" />`,
    ...out.head.links.map((l) => `<link rel="${attr(l.rel)}" href="${attr(l.href)}" />`),
    ...out.head.og.map((m) => `<meta property="${attr(m.property)}" content="${attr(m.content)}" />`),
    ...out.head.twitter.map((m) => `<meta name="${attr(m.name)}" content="${attr(m.content)}" />`),
    ...out.jsonLd.map((o) => `<script type="application/ld+json">${ld(o)}</script>`),
  ].join('\n    ');
  let html = shell
    .replace(/<title>[\s\S]*?<\/title>\s*/i, '')
    .replace(/<meta\s+(?:name|property)="(?:description|robots|og:[^"]*|twitter:[^"]*)"[^>]*>\s*/gi, '')
    .replace(/<link\s+rel="canonical"[^>]*>\s*/gi, '');
  html = html.includes('</head>') ? html.replace('</head>', `    ${tags}\n  </head>`) : `${tags}\n${html}`;
  return html.replace('<!--seo-facts-->', () => `<noscript>${out.factsHtml}</noscript>`);
}
