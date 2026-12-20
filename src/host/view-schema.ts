/**
 * 只读压缩视图的 wire 校验 schema（运行时锁形）。
 *
 * 与 core/viewmodel.ts 的 CompressionView 类型同形：以 `z.ZodType<CompressionView>`
 * 注解在编译期锁死输出兼容（schema 输出须能赋给 CompressionView），任一侧改形
 * 先在此爆类型错。视图在宿主 publishView 经 viewSchema.parse 后才推送 client，
 * 故本 schema 即 wire 契约本身；client.js 只读渲染不复验。
 */
import { z } from 'zod';
import type { CompressionView } from '../core/viewmodel.js';
import type { HistoryBlockId, SurfaceBlockId } from '../core/types.js';

export const compressionViewSchema: z.ZodType<CompressionView> = z
  .object({
    schemaVersion: z.literal(1),
    totals: z
      .object({
        surfaceTokens: z.number(),
        candidateTokens: z.number(),
        surfaceBlockCount: z.number(),
        checkpointCount: z.number(),
        historyBlockCount: z.number(),
        shadowedBlockCount: z.number(),
      })
      .strict(),
    counts: z
      .object({
        compressCompleted: z.number(),
        nativeCompressCompleted: z.number(),
        toolCallTotal: z.number(),
        lockActive: z.boolean(),
      })
      .strict(),
    blocks: z.array(
      z
        .object({
          // 块号为模板字面量（`b${number}`/`h${number}`）：运行时仍为普通字符串，
          // transform 只收窄输出类型与 CompressionView 对齐。
          id: z.string().transform((v): SurfaceBlockId => v as SurfaceBlockId),
          kind: z.enum(['user', 'developer', 'assistant', 'checkpoint', 'standing', 'unknown']),
          seqs: z.array(z.number()),
          tokens: z.number(),
          status: z.enum(['retired', 'candidate', 'standing', 'protected']),
          summaryText: z.string().nullable(),
        })
        .strict(),
    ),
    transactions: z.array(
      z
        .object({
          compactionId: z.string(),
          origin: z.enum(['plugin', 'native']),
          kind: z.enum(['compress', 'retire', 'rewrite', 'restore']),
          endSeq: z.number(),
          grossTokens: z.number().nullable(),
          summaryText: z.string().nullable(),
          summaryTokens: z.number().nullable(),
          netTokens: z.number().nullable(),
          checkpointBlockId: z
            .string()
            .nullable()
            .transform((v): SurfaceBlockId | HistoryBlockId | null => v as SurfaceBlockId | HistoryBlockId | null),
        })
        .strict(),
    ),
    cumulativeNetTokens: z.number().nullable(),
    uncomputableRows: z.number(),
    textsPending: z.boolean(),
  })
  .strict();
