import { defineEventHandler } from 'h3'
import { getRuntime } from '../runtime'

export default defineEventHandler(event => getRuntime().api.handler(event))
