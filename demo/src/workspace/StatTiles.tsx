import { memo } from 'react'

interface StatTilesProps {
  unread: number
  starred: number
  openTasks: number
  showing: number
}

export const StatTiles = memo(function StatTiles({ unread, starred, openTasks, showing }: StatTilesProps) {
  const tiles = [
    { label: 'Unread', value: unread },
    { label: 'Starred', value: starred },
    { label: 'Open tasks', value: openTasks },
    { label: 'Showing', value: showing },
  ]
  return (
    <ul className="stat-tiles">
      {tiles.map((tile) => (
        <li key={tile.label} className="stat-tile">
          <span className="stat-tile__label">{tile.label}</span>
          <span className="stat-tile__value tabular">{tile.value}</span>
        </li>
      ))}
    </ul>
  )
})
