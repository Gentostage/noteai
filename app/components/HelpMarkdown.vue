<script lang="ts">
import { defineComponent } from 'vue'
import type { HelpPageAddress } from '#shared/help'
import { renderHelpMarkdown } from '~/utils/helpMarkdown'

export default defineComponent({
  props: { text: { type: String, required: true } },
  emits: {
    navigate: (_event: MouseEvent, _page: HelpPageAddress) => true,
  },
  setup(props, { emit }) {
    return () => renderHelpMarkdown(props.text, (event, page) => emit('navigate', event, page))
  },
})
</script>
