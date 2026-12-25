import { memo } from 'react'
import { LINKS } from '../lib/links'
import { BrandMark } from '../shell/Icons'

export const Header = memo(function Header() {
  return (
    <header className="header">
      <a className="brand" href="#home">
        <BrandMark />
        performance-engine
      </a>
      <nav className="header__nav" aria-label="Page">
        <a href="#problems">Problems</a>
        <a href="#install">Install</a>
        <a href={LINKS.github}>GitHub</a>
      </nav>
    </header>
  )
})
