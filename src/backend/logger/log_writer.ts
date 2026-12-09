import { existsSync, renameSync } from 'fs'
import fsPromises from 'fs/promises'
import path from 'path'

import { LogLevel, LogPrefix } from './constants'
import { formatLogMessage } from './formatter'

import type { LogOptions } from './types'

import { getLogFilePath, logDebug } from './index'

const LOG_LEVEL_LOGGING_FUNC: Record<LogLevel, (message: string) => unknown> = {
  DEBUG: console.log,
  INFO: console.log,
  WARNING: console.warn,
  ERROR: console.error
}

/** Default size a log file may reach before it is rotated to `.old` */
export const MAX_LOG_FILE_BYTES = 50 * 1024 * 1024

/** State used to collapse consecutive identical lines */
interface RepeatedLineState {
  /** Last non-empty line written to the log file */
  lastLine: string | null
  /** Number of consecutive times {@link lastLine} was repeated since */
  repeatCount: number
}

export default class LogWriter {
  /** The log file path the writer should write into */
  public readonly logFilePath: string
  /** Whether the writer should also output to `console.log`/`.warn`/`.error` */
  readonly #outputToOsStreams: boolean
  /**
   * Whether logs are disabled. If they are, calls to {@link logBase} that don't
   * have the {@link LogOptions#forceLog} option set aren't logged
   */
  readonly #logsDisabled: boolean

  /** Maximum size in bytes before rotating the active log file to `.old` */
  readonly #maxFileBytes: number

  readonly #isGeneralLog: boolean

  /**
   * Whether the log file was already written to by this writer. Used to rotate
   * log files
   */
  #wasWrittenTo: boolean
  /** Whether the log file was closed by calling {@link close} */
  #isClosed: boolean
  /** Number of bytes written to the current log file since creation/rotation */
  #bytesWritten: number
  /** Used to collapse consecutive duplicate lines */
  #repeatedLineState: RepeatedLineState
  /**
   * A {@link Promise} the writer waits for before writing new messages to the
   * file. This is used in case a Promise is passed to {@link writeString}
   */
  #messageWaitPromise: Promise<unknown>

  public constructor(
    logFilePath: string,
    outputToOsStreams: boolean,
    logsDisabled: boolean,
    maxFileBytes: number = MAX_LOG_FILE_BYTES
  ) {
    this.logFilePath = logFilePath
    this.#outputToOsStreams = outputToOsStreams
    this.#logsDisabled = logsDisabled
    this.#maxFileBytes = maxFileBytes
    this.#isGeneralLog = logFilePath === getLogFilePath({})
    this.#wasWrittenTo = false
    this.#isClosed = false
    this.#bytesWritten = 0
    this.#repeatedLineState = { lastLine: null, repeatCount: 0 }
    this.#messageWaitPromise = Promise.resolve()
  }

  public get oldLogFilePath(): string {
    return this.logFilePath + '.old'
  }

  /**
   * Renames {@link logFilePath} to {@link oldLogFilePath} if it exists. If
   * {@link oldLogFilePath} already exists, it is overwritten
   */
  #archiveOldLogFile() {
    // NOTE: This function needs to be synchronous since, in practice, most
    //       LogWriter users don't `await` the `logXXX` calls. If this function
    //       would be async, Having two calls happen in quick succession will
    //       make them both try to archive the log file, which doesn't go well
    const haveToArchive = existsSync(this.logFilePath)
    if (!haveToArchive) return
    return renameSync(this.logFilePath, this.oldLogFilePath)
  }

  /**
   * Tries to rotate {@link logFilePath} to {@link oldLogFilePath} once it
   * reached {@link #maxFileBytes}. If the file can't be renamed (e.g. the `.old`
   * file is locked), it is truncated instead, so the size limit holds either
   * way. This never throws, and always resets the byte counter and the
   * repeated-line state, so a failure isn't retried on every single write.
   * @returns A notice to write at the top of the new log file
   */
  async #rotateLogFile(): Promise<string> {
    const oldLogFileName = path.basename(this.oldLogFilePath)
    let notice: string
    try {
      this.#archiveOldLogFile()
      notice = `[Heroic: log file reached its size limit, earlier output was moved to "${oldLogFileName}"]\n`
    } catch {
      try {
        await fsPromises.truncate(this.logFilePath)
        notice = `[Heroic: log file reached its size limit and could not be moved to "${oldLogFileName}", earlier output was discarded]\n`
      } catch {
        // Nothing else we can do; keep appending and try again once another
        // `#maxFileBytes` were written
        notice = ''
      }
    }

    this.#bytesWritten = 0
    // The line a pending repeat count refers to is no longer in this file
    this.#repeatedLineState = { lastLine: null, repeatCount: 0 }
    return notice
  }

  /**
   * Collapses consecutive identical non-empty lines into a single line followed
   * by a "last line repeated" marker.
   *
   * Lines are compared as they arrive: game output comes in arbitrary chunks,
   * so a line that is split across two chunks is not recognized as a repeat.
   * This is expected; the size limit is what actually bounds the file.
   *
   * This function does not modify the writer's state, the returned state has to
   * be stored once the output was actually written.
   * @returns The text to write (may be empty) and the resulting state
   */
  #collapseRepeatedLines(
    message: string,
    state: RepeatedLineState
  ): { output: string; state: RepeatedLineState } {
    let { lastLine, repeatCount } = state
    const normalized = message.endsWith('\n') ? message.slice(0, -1) : message
    const lines = normalized.split('\n')
    const outputLines: string[] = []

    for (const line of lines) {
      if (line.trim().length > 0 && line === lastLine) {
        repeatCount += 1
        continue
      }

      if (repeatCount > 0) {
        const times = repeatCount === 1 ? 'time' : 'times'
        outputLines.push(`[Heroic: last line repeated ${repeatCount} ${times}]`)
        repeatCount = 0
      }

      lastLine = line.trim().length > 0 ? line : null
      outputLines.push(line)
    }

    const output = outputLines.length ? `${outputLines.join('\n')}\n` : ''
    return { output, state: { lastLine, repeatCount } }
  }

  /**
   * Writes a string to the log file, waiting for any previous messages in the
   * queue to be written first
   */
  async writeString(
    message: string | Promise<string>,
    forceLog: boolean = false
  ): Promise<void> {
    if (this.#isClosed)
      throw new Error(
        `Attempted to write to log file "${this.logFilePath}" after it was closed`
      )

    if (this.#logsDisabled && !forceLog) {
      return
    }

    if (!this.#wasWrittenTo) {
      this.#wasWrittenTo = true
      this.#archiveOldLogFile()

      // print this message only once when a new log file is created and it's not the general log
      if (!this.#isGeneralLog)
        logDebug(`Logging to file(s) ${this.logFilePath}`, LogPrefix.Backend)
      const dirname = path.dirname(this.logFilePath)
      this.#messageWaitPromise = this.#messageWaitPromise.then(() =>
        fsPromises.mkdir(dirname, { recursive: true })
      )
    }

    const writePromise = this.#messageWaitPromise.then(async () => {
      const resolvedMessage = await message
      if (!resolvedMessage.trim().length) return

      let collapsed = this.#collapseRepeatedLines(
        resolvedMessage,
        this.#repeatedLineState
      )
      // Only repeats of the last line, nothing to write yet
      if (!collapsed.output.length) {
        this.#repeatedLineState = collapsed.state
        return
      }

      let output = collapsed.output
      if (
        this.#bytesWritten > 0 &&
        this.#bytesWritten + Buffer.byteLength(output, 'utf-8') >
          this.#maxFileBytes
      ) {
        const notice = await this.#rotateLogFile()
        collapsed = this.#collapseRepeatedLines(
          resolvedMessage,
          this.#repeatedLineState
        )
        output = notice + collapsed.output
      }

      await fsPromises.appendFile(this.logFilePath, output, 'utf-8')
      // Only update our state once we know the output is in the file
      this.#bytesWritten += Buffer.byteLength(output, 'utf-8')
      this.#repeatedLineState = collapsed.state
    })

    this.#messageWaitPromise = writePromise.catch(() => {})
    await writePromise
  }

  /**
   * Formats a log message and logs it to {@link logFilePath} and, if enabled,
   * the console
   */
  private async logBase(
    message: unknown,
    level: LogLevel,
    options_or_prefix?: LogOptions
  ): Promise<void> {
    let options: LogOptions
    if (typeof options_or_prefix === 'string') {
      options = { prefix: options_or_prefix }
    } else {
      options = options_or_prefix ?? {}
    }

    const messageStrPromise = formatLogMessage(
      message,
      level,
      options.prefix ?? LogPrefix.General
    )

    const fileWritePromise = this.writeString(
      messageStrPromise,
      options.forceLog
    )
    const consoleLogWritePromise = this.#outputToOsStreams
      ? messageStrPromise.then(LOG_LEVEL_LOGGING_FUNC[level])
      : Promise.resolve()
    await Promise.all([fileWritePromise, consoleLogWritePromise])
  }

  public logDebug(message: unknown, options?: LogOptions) {
    return this.logBase(message, 'DEBUG', options)
  }

  public logInfo(message: unknown, options?: LogOptions) {
    return this.logBase(message, 'INFO', options)
  }

  public logWarning(message: unknown, options?: LogOptions) {
    return this.logBase(message, 'WARNING', options)
  }

  public logError(message: unknown, options?: LogOptions) {
    return this.logBase(message, 'ERROR', options)
  }

  /**
   * Writes a final message to the log file before closing it. Any future calls
   * of {@link writeString} will throw an Error
   */
  public async close() {
    await this.writeString('============= End of log =============')
    this.#isClosed = true
  }
}
