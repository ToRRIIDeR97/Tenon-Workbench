import { randomFrom } from "../../../core/test/lib/generate-thread-steps"
import { convertHTMLToMarkdown, extractTextFromHTML } from "@/tool/webfetch"

const scripted = [
  "",
  "   ",
  "plain text",
  "<!doctype html><html><head><title>Two &amp; three</title><meta charset=utf8><style>p{}</style></head><body><h1>Hi</h1><p>One</p></body></html>",
  "<h1>One</h1><h2>Two</h2><h3>Three</h3><h6>Six</h6><hr><p>End</p>",
  "<p>a <b> bold </b>and<i> it</i><em></em> <strong> </strong>x</p>",
  "<ul><li>One</li><li>Two<ul><li>In</li></ul></li><li><p>Para</p><p>More</p></li></ul>",
  '<ol start="3"><li>a</li> <li>b</li></ol><ol start="x"><li>a</li></ol><ol start="0"><li>a<li>b</ol>',
  "<ol start=' '><li>a</li></ol><ol start='-1.5'><li>a</li></ol><ol start=''><li>a</li></ol>",
  "<blockquote><p>a</p><blockquote>b<br>c</blockquote></blockquote>",
  '<pre><code class="hl language-ts x">const a = "b"\n\n```js\n</code></pre>',
  "<pre><code>a\n````\nb</code></pre><pre>plain\n  pre</pre><pre> <code>x</code></pre>",
  "<p><code>a`b</code> <code>``</code> <code> x </code> <code>`</code><code></code> <code>a\nb</code></p>",
  '<a href="/a (b)" title="say &quot;hi&quot;\n\n there">link</a> <a>none</a> <a href="">empty</a> <a href="/x"></a>',
  '<img src="a b.png" alt="[x]\n\n  y" title="t"><img alt="no"><img src="c.png">',
  "<table><thead><tr><th>A</th><th>B</th></tr></thead><tr><td>1</td><td>2</td></tr></table><table>stray<tr><td>x</table>",
  "<p># no</p><p>1. no</p><p>- no</p><p>+ no</p><p>=== no</p><p>~~~ no</p><p>&gt; no</p><p>####### x</p><p>a_b*c`d[e]\\</p>",
  "<div>a<div>b</div>c</div><span>d</span>\n<span>e</span><!-- c -->f<p>g",
  "<svg><title>t</title><style>x{}</style><a href='x'>y</a><path/></svg><math><mi>z</mi></math>",
  "<noscript><p>off</p></noscript><script>if (a<b) {}</script><iframe>x</iframe><object><p>o<p>q</object>r<embed>s",
  "<head><noscript><link href=x></noscript></head><template><p>t</p></template><textarea>\n<b></textarea>",
  "<select><option>a<option selected>b</select><details><summary>S</summary>d</details><dl><dt>t<dd>d</dl>",
  "a\u00a0<b>\u00a0b\u00a0</b>\u00a0c<i>\u2003d </i> e<em> \u00a0</em>",
  "&lt;b&gt; &copy &copy; &notit; &notin; &#65; &#x41; &#0; &#128; &#x110000; &#99999999999; &amp &unknown; &; &# &#x &NotEqualTilde; &ampx",
  "a < b <3 <> </> </ > </ x> <!> x> <!-> y> <!--> z <!---> <![CDATA[q]]> <?php p ?> <!x y> e",
  "<p a='1>2' b=\"</p>\" c=d>e</p a=b>f<br/>g</br>h</p>i<P>J</p >k<div/>l",
  "<b><p>a</b>b</p><a href=1>c<a href=2>d</a><i><b>e</i>f</b><form><form>g</form>h</form>",
  "<title>a &amp; <b> </title x>c<script>d</script>e<STYLE>f</styles>g</STYLE>h",
  "x</script y",
  "x<scr",
  "x<div",
  "x<div a",
  "x<!-- y",
  "x<!doc",
  "x<?p",
  "x</",
  "x</1",
  "x<",
  "x<title>y",
  "x<title>y</tit",
  "<frameset><frame></frameset>",
  "</body></html><p>after",
  "a<b>b </b> c<b>d </b><i> e</i> <i>f </i><p>g",
  "<ul><li>a<ul><li>b</li></ul> tail</li><li><ul><li>c</li></ul><b>d</b></li></ul>",
  ...["li", "td", "p", "option", "dd", "tr", "button", "rt", "tbody"].map(
    (name) => `a<noscript><${name}>b<${name}>c</noscript>d<i>e</noscript>f`,
  ),
  "a<noscript><thead><td>b<td>c</noscript>d",
  ...["li", "td", "p", "option", "dd", "tr", "button", "rt", "tbody", "th", "optgroup", "span"].map(
    (name) => `<${name}>x<noscript><${name}>b<${name}>c</${name}>d</${name}>e`,
  ),
  "<thead>x<noscript><thead>a<td>b</thead>e",
  "<p>x<noscript>a<p>b<div>c</p>d",
  "<pre>x<b>a </b> c <b> d</b></pre>",
  "a<svg><script/>b</svg>c",
  "a<svg><style/>b</svg>c<style>d</style>e",
  "a<svg><title><object/>b</title>c</svg>d",
  "a<svg><desc>x<object/>b</desc>c<object/>d</svg>e",
  "a<math><mi><embed/><object/>b</mi>c</math></object>d",
  "<body class=a><p>x</p></body><body id=turndown><p>y",
]

const pieces = [
  ...[
    "div",
    "p",
    "span",
    "b",
    "em",
    "a href='/x y' title=t",
    "ul",
    "ol",
    "ol start=4",
    "li",
    "code",
    "pre",
    "blockquote",
  ],
  ...["h2", "table", "tr", "td", "th", "tbody", "script", "style", "title", "svg", "math", "mi", "noscript", "object"],
  ...["i", "strong", "a", "option", "button", "template", "body", "head", "form", "dd", "dt", "textarea"],
]
const raw = ["script", "style", "title", "noscript", "textarea"]
const loose = [
  "<br>",
  "<hr>",
  "<img src=a alt='b c'>",
  "<input>",
  "<br/>",
  "<svg/>",
  "<!-- c -->",
  "<wbr>",
  "</p>",
  "</br>",
]
const texts = [
  "a",
  " ",
  " b ",
  "\n",
  "\u00a0",
  "1. x",
  "- y",
  "# z",
  "_",
  "`",
  "&amp;",
  "&nbsp;",
  "&lt",
  "&#8217;",
  "\r\n",
  "c\n\n d",
  "*",
  "\u2028",
]

function generate(seed: number) {
  const random = randomFrom(seed)
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T
  const open: string[] = []
  let out = ""
  const count = 3 + Math.floor(random() * 25)
  for (let index = 0; index < count; index++) {
    const kind = random()
    if (kind < 0.35) {
      const tag = pick(pieces)
      out += random() < 0.03 && !raw.includes(tag) ? `<${tag}/>` : `<${tag}>`
      open.push(tag.split(" ")[0]!)
    } else if (kind < 0.55 && open.length) {
      const at = random() < 0.9 ? open.length - 1 : Math.floor(random() * open.length)
      out += `</${open.splice(at, 1)[0]}>`
    } else if (kind < 0.65) out += pick(loose)
    else out += pick(texts)
  }
  return (/<(svg|math)/.test(out) ? out.replaceAll(/<\/(p|br)>/g, "") : out) + "\n"
}

function markdown(html: string) {
  try {
    return convertHTMLToMarkdown(html)
  } catch {
    return null
  }
}

export function htmlCases(seed: number, count: number, write: (line: string) => void) {
  const sources = [...scripted, ...Array.from({ length: count }, (_, index) => generate(seed + index))]
  for (const html of sources) write(JSON.stringify({ html, text: extractTextFromHTML(html), markdown: markdown(html) }))
}
