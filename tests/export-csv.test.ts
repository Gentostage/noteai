import { expect, it } from 'vitest'
import type { Field } from '../server/db/schema'
import { csvTable } from '../server/export/csv'

function field(id: string, type: Field['type'], name: string, unit: string | null = null): Field {
  return {
    id, type, name, unit, collectionId: 'таблица', targetCollectionId: type === 'link' ? 'справочник' : null,
    position: 0, version: 1, archived: false, aggregates: [], computed: null, required: false, inside: null,
  }
}

it('выгружает все типы, названия, единицы и идентификаторы для русского Excel', () => {
  const table = csvTable([
    field('text', 'text', 'Текст; "заметка"'),
    field('integer', 'integer', 'Число', 'шт.'),
    field('decimal', 'decimal', 'Дробь', 'м'),
    field('money', 'money', 'Сумма'),
    field('boolean', 'boolean', 'Отметка'),
    field('date', 'date', 'Дата'),
    field('datetime', 'datetime', 'Время'),
    field('choice', 'choice', 'Вариант'),
    field('link', 'link', 'Связь'),
  ], 'America/Los_Angeles')

  expect(table.header).toBe('\uFEFFID;"Текст; ""заметка""";Число (шт.);Дробь (м);Сумма;Сумма (валюта);Отметка;Дата;Время;Вариант;Вариант (ID);Связь;Связь (ID)\r\n')
  expect(table.row({
    id: '84c90bdf-5633-4f4a-af09-94a65a25c9ff',
    text: 'Первая "строка";\r\nвторая\nтретья',
    integer: -12,
    decimal: '-0.012345678901234567890',
    money: { amount: '-123456789012345678901.2300', currency: 'RUB' },
    boolean: false,
    date: '2026-03-02',
    datetime: '2026-03-02T00:01:02.000000Z',
    choice: { id: 'a120556d-fd9c-4814-9c57-49cc4a6e2fc3', label: 'Дерево' },
    link: { id: '5cf9d427-f2cd-4fee-a130-8f2474aa5ce5', label: 'Эскиз; первый' },
  })).toBe('84c90bdf-5633-4f4a-af09-94a65a25c9ff;"Первая ""строка"";\r\nвторая\nтретья";-12;-0,012345678901234567890;-123456789012345678901,2300;RUB;Нет;2026-03-02;2026-03-01 16:01:02;Дерево;a120556d-fd9c-4814-9c57-49cc4a6e2fc3;"Эскиз; первый";5cf9d427-f2cd-4fee-a130-8f2474aa5ce5\r\n')
})

it('обезвреживает формулы в заголовках и текстах, сохраняя отрицательные числа', () => {
  const table = csvTable([
    field('text', 'text', ' \t=Текст'),
    field('integer', 'integer', 'Число'),
    field('link', 'link', '@Связь'),
  ], 'UTC')

  expect(table.header).toBe("\uFEFFID;' \t=Текст;Число;'@Связь;'@Связь (ID)\r\n")
  expect(table.row({ id: '1', text: '-12', integer: -12, link: { id: '2', label: '\u200B\t+1' } }))
    .toBe("1;'-12;-12;'\u200B\t+1;2\r\n")
  expect(table.row({ id: '1', text: '\r\n@A1', integer: 0, link: { id: '2', label: '=1;"3"' } }))
    .toBe('1;"\'\r\n@A1";0;"\'=1;""3""";2\r\n')
})

it('показывает ошибки вычисления и сохраняет пару колонок для нескольких валют и пустых ячеек', () => {
  const table = csvTable([
    field('money', 'money', 'Свод'),
    field('decimal', 'decimal', 'Расчёт'),
    field('choice', 'choice', 'Выбор'),
    field('boolean', 'boolean', 'Отметка'),
  ], 'UTC')

  expect(table.row({
    id: '1', money: [{ amount: '-4.010', currency: 'EUR' }, { amount: '1.20', currency: 'RUB' }],
    decimal: { error: 'DIVISION_BY_ZERO' }, choice: null, boolean: true,
  })).toBe("1;'-4,010 | 1,20;EUR | RUB;Деление на ноль;;;Да\r\n")
  expect(table.row({ id: '2', money: { error: 'MIXED_CURRENCIES' } })).toBe('2;Разные валюты;;;;;\r\n')
  expect(table.row({ id: '3', money: [] })).toBe('3;;;;;;\r\n')
})
