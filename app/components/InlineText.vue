<script lang="ts">
import { defineComponent, h } from 'vue'
import { renderInlineText } from '../utils/inlineText'

export default defineComponent({
  props: {
    text: { type: String, required: true },
  },
  setup(props) {
    return () => h('span', renderInlineText(props.text))
  },
})
</script>
