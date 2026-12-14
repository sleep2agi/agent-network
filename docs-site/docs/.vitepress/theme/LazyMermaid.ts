import { defineAsyncComponent } from 'vue'

// The query bypasses the exact alias for the plugin's eager registration.
export default defineAsyncComponent(() => import('vitepress-plugin-mermaid/Mermaid.vue?lazy'))
