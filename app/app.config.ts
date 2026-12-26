export default defineAppConfig({
  ui: {
    colors: { primary: 'blue', neutral: 'zinc' },
    button: { slots: { base: 'min-h-11 min-w-11' }, defaultVariants: { size: 'md' } },
    dropdownMenu: { slots: { content: 'min-w-48 rounded-xl shadow-none', item: 'min-h-11 px-3' } },
    modal: { slots: { content: 'shadow-none rounded-2xl' } },
  },
})
