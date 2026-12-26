<script lang="ts">
import { defineComponent, h } from 'vue'
import { renderPhoneText } from '../utils/noteMarkdown'

export default defineComponent({
  props: {
    text: { type: String, required: true },
  },
  setup(props) {
    return () => h('span', renderPhoneText(props.text))
  },
})
</script>
