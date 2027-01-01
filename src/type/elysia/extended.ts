import { Accelerate } from './accelerate'
import { ArrayBufferType } from './array-buffer'
import { ArrayString } from './array-string'
import { BooleanString } from './boolean-string'
import { Cookie } from './cookie'
import { DateType } from './date'
import { File } from './file'
import { Files } from './files'
import { Form } from './form'
import { IntegerString } from './integer-string'
import {
	CompositeType,
	EvaluateType,
	InterfaceType,
	MappedType,
	OmitType,
	PartialType,
	PickType,
	ReadonlyObjectType,
	RequiredType
} from './keep-config'
import { Numeric } from './numeric'
import { NumericEnum } from './numeric-enum'
import { ObjectString } from './object-string'
import { Problem } from './problem'
import { Uint8ArrayType } from './uint8-array'
import { UnionEnum } from './union-enum'

export const extendedOverrides: Record<string, unknown> = {
	Accelerate,
	ArrayBuffer: ArrayBufferType,
	ArrayString,
	BooleanString,
	Composite: CompositeType,
	Cookie,
	Date: DateType,
	Evaluate: EvaluateType,
	File,
	Files,
	Form,
	Interface: InterfaceType,
	IntegerString,
	Mapped: MappedType,
	Numeric,
	NumericEnum,
	ObjectString,
	Omit: OmitType,
	Partial: PartialType,
	Pick: PickType,
	Problem,
	ReadonlyObject: ReadonlyObjectType,
	Required: RequiredType,
	Uint8Array: Uint8ArrayType,
	UnionEnum
}
