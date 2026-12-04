import { test, expect, describe } from 'bun:test';
import { HtmlRenderer } from '../../src/lib/runbook-html.js';

describe('HtmlRenderer.render', () => {
  test('renders a full HTML document with the page title, a sidenav entry per lab, and a mermaid script tag', () => {
    const markdown = '# Demo Runbook\n\n## Lab 1: Routing Canary\n\nSome body text.\n';
    const html = new HtmlRenderer().render(markdown, { title: 'Demo Runbook' });
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('Demo Runbook - Runbook');
    expect(html).toContain('id="lab-1-routing-canary"');
    expect(html).toContain('mermaid');
  });

  test('gives same-named headings in different sections distinct ids, each matching its sidenav href', () => {
    const markdown = [
      '# X',
      '',
      '## Lab 1: A',
      '',
      '### auth-jwt-realm',
      '',
      'one',
      '',
      '## Lab 2: B',
      '',
      '### auth-jwt-realm',
      '',
      'two',
      '',
      '## Cleanup',
      '',
      '### auth-jwt-realm',
      '',
      'three',
      '',
    ].join('\n');
    const html = new HtmlRenderer().render(markdown, { title: 'X' });

    const ids = [...html.matchAll(/<h3 id="([^"]+)">auth-jwt-realm<\/h3>/g)].map(m => m[1]);
    expect(ids).toEqual(['auth-jwt-realm', 'auth-jwt-realm-2', 'auth-jwt-realm-3']);
    const hrefs = [...html.matchAll(/<a class="nav-h3" href="#([^"]+)">auth-jwt-realm<\/a>/g)].map(
      m => m[1],
    );
    expect(hrefs).toEqual(ids);
  });

  test('a heading that collides with a section id is disambiguated too', () => {
    const html = new HtmlRenderer().render('# X\n\n## Cleanup\n\n### Cleanup\n', { title: 'X' });
    expect(html).toContain('<details class="lab" id="cleanup" open>');
    expect(html).toContain('<h3 id="cleanup-2">Cleanup</h3>');
    expect(html).toContain('<a class="nav-h3" href="#cleanup-2">');
  });

  test('never renders a usecase hero section (no equivalent concept carried over from agentgateway)', () => {
    const html = new HtmlRenderer().render('# X\n\n## Lab 1: Y\n', { title: 'X' });
    expect(html).not.toContain('class="hero"');
  });

  test("KEY_TERMS highlights this repo's own CRD names, not agentgateway-only ones", () => {
    const html = new HtmlRenderer().render('# X\n\n## Lab 1: Y\n', { title: 'X' });

    // KEY_TERMS drives highlightKeyTerms(), which runs client-side after page load (there's no
    // server-side DOM here) - extract the actual embedded list so this test exercises the exact
    // regex the browser will build and run, not a copy hand-maintained in the test.
    const match = html.match(/var KEY_TERMS = \[([\s\S]*?)\];/);
    expect(match).not.toBeNull();
    const terms = match[1].match(/'([^']+)'/g).map(s => s.slice(1, -1));

    expect(terms).toContain('EnterpriseKgatewayTrafficPolicy');
    expect(terms).not.toContain('EnterpriseAgentgatewayPolicy');
    expect(terms).not.toContain('AgentgatewayBackend');

    const pattern = new RegExp('\\b(' + terms.join('|') + ')\\b', 'g');
    const wrapped = 'kind: EnterpriseKgatewayTrafficPolicy'.replace(
      pattern,
      '<mark class="key-term">$1</mark>',
    );
    expect(wrapped).toContain('<mark class="key-term">EnterpriseKgatewayTrafficPolicy</mark>');
  });

  test("never emits live HTML from markdown text, but keeps the runbook's own details/summary blocks", () => {
    const markdown = [
      '# X',
      '',
      '## Lab 1: A',
      '',
      '**XSS <script>alert(1)</script> label** and <img src=x onerror=alert(1)>',
      '',
      '<details>',
      '<summary>Copy-paste export block</summary>',
      '',
      '```bash',
      'export A=""',
      '```',
      '',
      '</details>',
      '',
    ].join('\n');
    const html = new HtmlRenderer().render(markdown, { title: 'X' });
    const body = html.slice(html.indexOf('<main'));
    expect(body).not.toContain('<script>alert');
    expect(body).not.toContain('<img');
    expect(body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(body).toContain('<details>');
    expect(body).toContain('<summary>Copy-paste export block</summary>');
  });

  test("does not end a lab body with the markdown's section separator", () => {
    const markdown = '# X\n\n## Lab 1: A\n\nbody one\n\n---\n\n## Lab 2: B\n\nbody two\n';
    const html = new HtmlRenderer().render(markdown, { title: 'X' });
    const body = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
    expect(body).not.toContain('<hr');
    expect(body).toContain('body one');
  });

  test('gives code inside a blockquote its own background so it stays distinct from the callout', () => {
    const html = new HtmlRenderer().render('# X\n\n## Lab 1: A\n\n> use `code` here\n', {
      title: 'X',
    });
    expect(html).toContain('blockquote code { background: var(--surface); }');
  });
});
