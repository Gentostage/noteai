<script lang="ts">
import { defineComponent } from 'vue'
import { renderNoteMarkdown } from '../utils/noteMarkdown'

export default defineComponent({
  props: {
    text: { type: String, required: true },
    phones: Boolean,
  },
  setup(props) {
    return () => renderNoteMarkdown(props.text, props.phones)
  },
})
</script>
