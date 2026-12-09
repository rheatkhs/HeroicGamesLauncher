import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import LogWriter, { MAX_LOG_FILE_BYTES } from '../log_writer'

jest.mock('../index', () => ({
  getLogFilePath: jest.fn(() => '/tmp/heroic-general.log'),
  logDebug: jest.fn()
}))

const ROTATION_NOTICE =
  '[Heroic: log file reached its size limit, earlier output was moved to "launch.log.old"]'

describe('LogWriter', () => {
  let tmpDir: string
  let logFilePath: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'heroic-log-writer-'))
    logFilePath = join(tmpDir, 'launch.log')
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('archives an existing log file to .old on the first write', async () => {
    writeFileSync(logFilePath, 'previous session\n')
    const writer = new LogWriter(logFilePath, false, false)

    await writer.writeString('new session')

    expect(readFileSync(writer.oldLogFilePath, 'utf-8')).toBe(
      'previous session\n'
    )
    expect(readFileSync(logFilePath, 'utf-8')).toBe('new session\n')
  })

  it('collapses consecutive identical lines across writes and chunks', async () => {
    const writer = new LogWriter(logFilePath, false, false)
    const spam = 'fixme:quartz:v4l_device_create Unhandled frame size type: 2.'

    await writer.writeString(spam)
    await writer.writeString(`${spam}\n${spam}\n`)
    await writer.writeString(spam)
    await writer.close()

    expect(readFileSync(logFilePath, 'utf-8')).toBe(
      [
        spam,
        '[Heroic: last line repeated 3 times]',
        '============= End of log =============',
        ''
      ].join('\n')
    )
  })

  it('uses singular form when a line is repeated once', async () => {
    const writer = new LogWriter(logFilePath, false, false)

    await writer.writeString('duplicate line')
    await writer.writeString('duplicate line')
    await writer.writeString('next line')

    expect(readFileSync(logFilePath, 'utf-8')).toBe(
      [
        'duplicate line',
        '[Heroic: last line repeated 1 time]',
        'next line',
        ''
      ].join('\n')
    )
  })

  it('rotates the active log file to .old when exceeding maxFileBytes', async () => {
    const writer = new LogWriter(logFilePath, false, false, 40)

    await writer.writeString('first entry that fits within limit')
    expect(existsSync(writer.oldLogFilePath)).toBe(false)

    await writer.writeString('second entry that triggers rotation')

    expect(readFileSync(writer.oldLogFilePath, 'utf-8')).toBe(
      'first entry that fits within limit\n'
    )
    expect(readFileSync(logFilePath, 'utf-8')).toBe(
      `${ROTATION_NOTICE}\nsecond entry that triggers rotation\n`
    )
  })

  it('only keeps a single .old file across multiple rotations', async () => {
    const writer = new LogWriter(logFilePath, false, false, 10)

    await writer.writeString('first entry')
    await writer.writeString('second entry')
    await writer.writeString('third entry')

    expect(readdirSync(tmpDir).sort()).toEqual(['launch.log', 'launch.log.old'])
    expect(readFileSync(writer.oldLogFilePath, 'utf-8')).toBe(
      `${ROTATION_NOTICE}\nsecond entry\n`
    )
    expect(readFileSync(logFilePath, 'utf-8')).toBe(
      `${ROTATION_NOTICE}\nthird entry\n`
    )
  })

  it('rotates at the default limit', async () => {
    const writer = new LogWriter(logFilePath, false, false)
    const chunkBytes = 1024 * 1024
    const chunkCount = MAX_LOG_FILE_BYTES / chunkBytes

    // Fill the file exactly up to the limit, with a different line per chunk
    for (let i = 0; i < chunkCount; i++) {
      await writer.writeString(String(i).padEnd(chunkBytes - 1, '.'))
    }
    expect(statSync(logFilePath).size).toBe(MAX_LOG_FILE_BYTES)
    expect(existsSync(writer.oldLogFilePath)).toBe(false)

    await writer.writeString('one more line')

    expect(statSync(writer.oldLogFilePath).size).toBe(MAX_LOG_FILE_BYTES)
    expect(readFileSync(logFilePath, 'utf-8')).toBe(
      `${ROTATION_NOTICE}\none more line\n`
    )
  })

  it('still writes a single message that is bigger than the limit', async () => {
    const writer = new LogWriter(logFilePath, false, false, 10)
    const bigMessage = 'a message that is a lot longer than ten bytes'

    await writer.writeString(bigMessage)
    expect(readFileSync(logFilePath, 'utf-8')).toBe(`${bigMessage}\n`)
    expect(existsSync(writer.oldLogFilePath)).toBe(false)

    await writer.writeString(`another ${bigMessage}`)
    expect(readFileSync(writer.oldLogFilePath, 'utf-8')).toBe(`${bigMessage}\n`)
    expect(readFileSync(logFilePath, 'utf-8')).toBe(
      `${ROTATION_NOTICE}\nanother ${bigMessage}\n`
    )
  })

  it('does not carry a repeat count over into the rotated file', async () => {
    const writer = new LogWriter(logFilePath, false, false, 20)

    await writer.writeString('spammed line')
    await writer.writeString('spammed line')
    await writer.writeString('spammed line')
    await writer.writeString('a different line')

    expect(readFileSync(writer.oldLogFilePath, 'utf-8')).toBe('spammed line\n')
    expect(readFileSync(logFilePath, 'utf-8')).toBe(
      `${ROTATION_NOTICE}\na different line\n`
    )
  })

  it('truncates the log file if it cannot be rotated', async () => {
    // Renaming a file onto a non-empty directory always fails
    mkdirSync(join(tmpDir, 'launch.log.old'))
    writeFileSync(join(tmpDir, 'launch.log.old', 'blocker'), '')
    const writer = new LogWriter(logFilePath, false, false, 200)

    await writer.writeString('first entry that fills the file'.padEnd(200, '.'))
    await expect(writer.writeString('second entry')).resolves.toBeUndefined()
    await writer.writeString('third entry')

    expect(readFileSync(logFilePath, 'utf-8')).toBe(
      [
        '[Heroic: log file reached its size limit and could not be moved to "launch.log.old", earlier output was discarded]',
        'second entry',
        'third entry',
        ''
      ].join('\n')
    )
  })

  it('does not count a repeated line that failed to be written', async () => {
    const writer = new LogWriter(logFilePath, false, false)
    await writer.writeString('first line')

    // Make appending fail by replacing the log file with a directory
    rmSync(logFilePath)
    mkdirSync(logFilePath)
    await expect(writer.writeString('lost line')).rejects.toThrow()
    rmSync(logFilePath, { recursive: true })

    await writer.writeString('lost line')
    await writer.writeString('next line')

    expect(readFileSync(logFilePath, 'utf-8')).toBe('lost line\nnext line\n')
  })
})
