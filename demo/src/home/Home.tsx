import type { ScenarioId } from '../scenarios/catalog'
import { LINKS } from '../lib/links'
import { Install } from './Install'
import { Problems } from './Problems'

const INSTALL = <Install />

export function Home({ selected }: { selected: ScenarioId }) {
  return (
    <>
      <div className="hero">
        <h1>Click a slow button. See what made it slow.</h1>
        <p>
          performance-engine follows each click through the requests and React renders it causes, then names the one to fix. This page is running it now.
        </p>
      </div>
      <Problems selected={selected} />
      {INSTALL}
      <footer className="footer">
        <a href={LINKS.github}>GitHub</a>
        <a href={LINKS.npm}>npm</a>
        <a href={LINKS.docs}>Documentation</a>
        <a href={LINKS.privacy}>Privacy</a>
        <span>MIT licensed</span>
      </footer>
    </>
  )
}
