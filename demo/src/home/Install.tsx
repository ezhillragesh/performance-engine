import { memo } from 'react'
import { CopyButton } from '../diagnosis/CopyButton'
import { LINKS } from '../lib/links'

function Snippet({ code }: { code: string }) {
  return (
    <div className="snippet">
      <pre>
        <code>
          {/* Break between words only: a flag such as --wait never splits at its hyphens. */}
          {code.split(' ').map((word, index) => (
            <span key={index}>{`${word} `}</span>
          ))}
        </code>
      </pre>
      <CopyButton text={code} label="Copy" className="button button--secondary button--sm" />
    </div>
  )
}

export const Install = memo(function Install() {
  return (
    <section id="install" className="install" aria-labelledby="install-title">
      <h2 id="install-title">Use it on your app</h2>

      <div className="install__part">
        <h3>Try it on your app</h3>
        <div>
          <Snippet code="npx performance-engine http://localhost:5173" />
          <p>Opens your app in Chrome. Do the slow thing, press Enter, read what caused the delay. Nothing to install.</p>
        </div>
      </div>

      <div className="install__part">
        <h3>Add it</h3>
        <div>
          <Snippet code="npm i -D performance-engine" />
          <Snippet code="import 'performance-engine/auto'" />
          <p>
            Make the import the first line of your entry file, before <code>react-dom</code>. It records on localhost only and does nothing in a production build. To choose budgets or record elsewhere, call{' '}
            <code>initPerfEngine()</code> yourself: see the <a href={LINKS.docs}>documentation</a>. Component names and render times come from React;
            other frameworks get clicks, requests and long tasks.
          </p>
        </div>
      </div>

      <div className="install__part">
        <h3>See it in Chrome DevTools</h3>
        <div>
          <ol className="steps">
            <li>
              Download and unzip the extension from the <a href={LINKS.extension}>latest release</a>.
            </li>
            <li>
              Open <code>chrome://extensions</code>, turn on Developer mode, choose Load unpacked and pick the folder.
            </li>
            <li>Reload your page, open DevTools and select the performance-engine tab.</li>
          </ol>
          <p>It works on this page too.</p>
          <figure className="panel-shot">
            <picture>
              <source srcSet={`${import.meta.env.BASE_URL}panel-dark.png`} media="(prefers-color-scheme: dark)" />
              <img
                src={`${import.meta.env.BASE_URL}panel-light.png`}
                width={1440}
                height={750}
                loading="lazy"
                alt="The performance-engine panel in DevTools: a list of problems, and the selected one with its trace, cause and suggested fix."
              />
            </picture>
            <figcaption>The DevTools panel, with example data.</figcaption>
          </figure>
        </div>
      </div>

      <div className="install__part">
        <h3>Use it with your coding agent</h3>
        <div>
          <p>Add the import above to your app first. Then connect the agent:</p>
          <Snippet code="claude mcp add performance-engine -- npx -y performance-engine mcp" />
          <p>Your agent can then read what was slow while you use your app. Agents without MCP can run one command:</p>
          <Snippet code="npx performance-engine report --wait 60" />
          <p>It waits up to 60 seconds for you to use the page, then prints the findings. The data stays on your machine until your agent reads it.</p>
        </div>
      </div>
    </section>
  )
})
