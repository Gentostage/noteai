import type { WidgetStyle } from './widgets'

type Accent = WidgetStyle['accent']
type Background = WidgetStyle['background']
type WidgetColors = {
  from: string
  to: string
  pattern: string
  text: string
  muted: string
  accents: Record<Accent, string>
}

const lightText = {
  text: '#ffffff',
  muted: '#e8eef8',
  accents: { blue: '#d8e8ff', green: '#c4f6dd', amber: '#ffe9bb', violet: '#f0d9ff' },
}

function colored(from: string, pattern: string, to = from): WidgetColors {
  return { from, to, pattern, ...lightText }
}

export const widgetPalette = {
  light: {
    surface: {
      from: '#ffffff', to: '#ffffff', pattern: '#edf1f8', text: '#171d2b', muted: '#505a6d',
      accents: { blue: '#1f56c4', green: '#146447', amber: '#815000', violet: '#663498' },
    },
    blue: colored('#1f56c4', '#2c5bc0'),
    ink: colored('#252c3b', '#343c4d'),
    green: colored('#17654f', '#2a694e'),
    plum: colored('#633969', '#6b4472'),
    ocean: colored('#164483', '#2b558d', '#215375'),
    forest: colored('#19493c', '#306450', '#225d45'),
    sunset: colored('#703953', '#81483f', '#7b452e'),
  },
  dark: {
    surface: {
      from: '#191919', to: '#191919', pattern: '#292b34', text: '#f6f7fa', muted: '#c2c8d3',
      accents: { blue: '#93bcff', green: '#89dfb6', amber: '#ffd27b', violet: '#dfb4ff' },
    },
    blue: colored('#183975', '#294681'),
    ink: colored('#222935', '#30384a'),
    green: colored('#164b3c', '#215744'),
    plum: colored('#4c2b54', '#573760'),
    ocean: colored('#142c56', '#233d69', '#1b435e'),
    forest: colored('#172f29', '#254d3f', '#1b4e3b'),
    sunset: colored('#4b253a', '#623933', '#5a3729'),
  },
} satisfies Record<'light' | 'dark', Record<Background, WidgetColors>>
