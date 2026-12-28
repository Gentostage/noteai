import { z } from 'zod'

// Политика страницы запрещает создавать код из строк, поэтому Zod не должен пробовать такое ускорение.
export default defineNuxtPlugin(() => { z.config({ jitless: true }) })
