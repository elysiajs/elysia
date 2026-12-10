import type { ElysiaFile } from './file'

const fileBrand = new WeakSet<object>()

export const markElysiaFile = (value: object) => {
	fileBrand.add(value)
}

export const isElysiaFile = (value: unknown): value is ElysiaFile =>
	typeof value === 'object' && value !== null && fileBrand.has(value)
