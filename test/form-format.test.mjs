import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import * as ff from '../src/form-format.js'

// Fixed "today" so a missing year is predictable.
const now = new Date(2026, 11, 15)
const commit = (rules, input) => ff.commitFieldValue(rules, input, now)
const rulesOf = (actions) => ff.parseFieldRules(actions)

describe('parseFieldRules', () => {
  test('reads Acrobat date, time, number, percent and special scripts', () => {
    assert.deepEqual(rulesOf({ Format: ['AFDate_FormatEx("mm/dd/yyyy");'], Keystroke: ['AFDate_KeystrokeEx("mm/dd/yyyy");'] }).format, {
      kind: 'date',
      format: 'mm/dd/yyyy',
    })
    assert.equal(rulesOf({ Format: ['AFDate_Format(2);'] }).format.format, 'mm/dd/yy')
    assert.equal(rulesOf({ Format: ['AFTime_Format(1);'] }).format.format, 'h:MM tt')
    assert.equal(rulesOf({ Format: ["AFTime_FormatEx('HH:MM:ss');"] }).format.format, 'HH:MM:ss')
    assert.deepEqual(rulesOf({ Format: ['AFNumber_Format(2, 0, 2, 0, "$", true);'] }).format, {
      kind: 'number',
      decimals: 2,
      sepStyle: 0,
      negStyle: 2,
      currency: '$',
      currencyPrepend: true,
    })
    assert.equal(rulesOf({ Format: ['AFPercent_Format(1, 0);'] }).format.kind, 'percent')
    assert.deepEqual(rulesOf({ Format: ['AFSpecial_Format(2);'] }).format, { kind: 'special', psf: 2 })
    assert.deepEqual(rulesOf({ Keystroke: ['AFSpecial_KeystrokeEx("AA-9999");'] }).format, { kind: 'mask', mask: 'AA-9999' })
  })
  test('reads range validation and ignores other scripts', () => {
    assert.deepEqual(rulesOf({ Validate: ['AFRange_Validate(true, 0, true, 100);'] }).range, { min: 0, max: 100 })
    assert.deepEqual(rulesOf({ Validate: ['AFRange_Validate(false, 0, true, 10);'] }).range, { max: 10 })
    assert.deepEqual(rulesOf({ Format: ['app.alert("hi")'], Validate: ['event.rc = false'] }), { format: null, range: null })
    assert.deepEqual(rulesOf(undefined), { format: null, range: null })
  })
  test('a comma inside a quoted argument does not split it', () => {
    assert.equal(rulesOf({ Format: ['AFDate_FormatEx("mmm d, yyyy")'] }).format.format, 'mmm d, yyyy')
  })
})

describe('dates', () => {
  const date = (fmt) => ({ format: { kind: 'date', format: fmt } })
  const cases = [
    ['mm/dd/yyyy', '12/14/2026', '12/14/2026'],
    ['mm/dd/yyyy', '1/2/26', '01/02/2026'],
    ['mm/dd/yyyy', '12142026', '12/14/2026'],
    ['mm/dd/yyyy', '2026-12-14', '12/14/2026'],
    ['mm/dd/yyyy', 'Dec 14, 2026', '12/14/2026'],
    ['mm/dd/yyyy', 'Monday, December 14th 2026', '12/14/2026'],
    ['mm/dd/yyyy', '3/4', '03/04/2026'],
    ['dd/mm/yyyy', '3/4/2026', '03/04/2026'],
    ['dd-mmm-yy', '4/3/99', '04-Mar-99'],
    ['mmmm d, yyyy', '12/14/26', 'December 14, 2026'],
    ['yyyy-mm-dd', '2026/1/5', '2026-01-05'],
    ['h:MM tt', '3:05pm', '3:05 pm'],
    ['HH:MM', '3:05 PM', '15:05'],
    ['m/d/yy h:MM tt', '12/14/26 9:30 am', '12/14/26 9:30 am'],
    ['mm/yy', '12/26', '12/26'],
  ]
  for (const [fmt, input, out] of cases) {
    test(`${input} as ${fmt} -> ${out}`, () => {
      assert.deepEqual(commit(date(fmt), input), { ok: true, value: out })
    })
  }
  test('rejects dates that do not exist and text that is not a date', () => {
    for (const bad of ['2/30/2026', '13/1/2026', 'hello', '12']) {
      const r = commit(date('mm/dd/yyyy'), bad)
      assert.equal(r.ok, false, bad)
      assert.match(r.message, /mm\/dd\/yyyy/)
    }
    assert.equal(commit(date('HH:MM'), '25:00').ok, false)
  })
  test('an empty entry is always accepted', () => {
    assert.deepEqual(commit(date('mm/dd/yyyy'), '  '), { ok: true, value: '' })
  })
})

describe('numbers', () => {
  const usd = rulesOf({ Format: ['AFNumber_Format(2, 0, 0, 0, "$", true);'] })
  test('currency formatting is stable when committed again', () => {
    assert.equal(commit(usd, '1234.5').value, '$1,234.50')
    assert.equal(commit(usd, '$1,234.50').value, '$1,234.50')
    assert.equal(commit(usd, '-12').value, '-$12.00')
    assert.equal(commit(usd, '(12)').value, '-$12.00')
    assert.equal(commit(usd, 'abc').ok, false)
  })
  test('European separators, parentheses for negatives, trailing currency', () => {
    const eur = rulesOf({ Format: ['AFNumber_Format(2, 2, 2, 0, " €", false);'] })
    assert.equal(commit(eur, '-1234.5').value, '(1.234,50 €)')
    assert.equal(commit(eur, '(1.234,50 €)').value, '(1.234,50 €)')
    assert.equal(commit(eur, '1234,5').value, '1.234,50 €')
  })
  test('percent fields store the fraction, as Acrobat does', () => {
    const pct = rulesOf({ Format: ['AFPercent_Format(1, 0);'] })
    assert.equal(commit(pct, '15%').value, '15.0%')
    assert.equal(commit(pct, '0.15').value, '15.0%')
    assert.equal(ff.numericValue('15.0%', pct.format), 0.15)
  })
  test('range validation', () => {
    const r = rulesOf({ Format: ['AFNumber_Format(0, 1, 0, 0, "", true);'], Validate: ['AFRange_Validate(true, 1, true, 10);'] })
    assert.deepEqual(commit(r, '5'), { ok: true, value: '5' })
    assert.equal(commit(r, '11').ok, false)
    assert.match(commit(r, '0').message, /between 1 and 10/)
    assert.equal(commit({ format: null, range: { min: 0 } }, 'x').ok, false)
  })
})

describe('special formats and masks', () => {
  const sp = (psf) => ({ format: { kind: 'special', psf } })
  test('ZIP, ZIP+4, phone, SSN', () => {
    assert.equal(commit(sp(0), '12345').value, '12345')
    assert.equal(commit(sp(1), '123456789').value, '12345-6789')
    assert.equal(commit(sp(2), '555.123.4567').value, '(555) 123-4567')
    assert.equal(commit(sp(2), '5551234').value, '555-1234')
    assert.equal(commit(sp(3), '123 45 6789').value, '123-45-6789')
    assert.equal(commit(sp(0), '1234').ok, false)
    assert.match(commit(sp(3), '12345').message, /Social Security/)
  })
  test('custom masks insert their literals', () => {
    const m = { format: { kind: 'mask', mask: 'AA-9999' } }
    assert.equal(commit(m, 'ab1234').value, 'ab-1234')
    assert.equal(commit(m, 'ab-1234').value, 'ab-1234')
    assert.equal(commit(m, '121234').ok, false)
  })
})

describe('display and keystrokes', () => {
  test('a raw value from the PDF is shown formatted', () => {
    const usd = rulesOf({ Format: ['AFNumber_Format(2, 0, 0, 0, "$", true);'] })
    assert.equal(ff.displayValue(usd, '1234.5'), '$1,234.50')
    assert.equal(ff.displayValue(usd, 'not a number'), 'not a number')
    assert.equal(ff.displayValue({ format: null }, 'x'), 'x')
  })
  test('number and special fields refuse letters', () => {
    const num = { format: { kind: 'number', decimals: 2, sepStyle: 0 } }
    assert.equal(ff.keystrokeAllowed(num, '5'), true)
    assert.equal(ff.keystrokeAllowed(num, 'a'), false)
    assert.equal(ff.keystrokeAllowed({ format: { kind: 'special', psf: 2 } }, 'x'), false)
    assert.equal(ff.keystrokeAllowed({ format: { kind: 'date', format: 'mm/dd/yyyy' } }, 'D'), true)
    assert.equal(ff.keystrokeAllowed(null, 'a'), true)
  })
})

describe('Acrobat script details', () => {
  test('\\u escapes in arguments are decoded (Acrobat writes $ as \\u0024)', () => {
    const r = rulesOf({ Format: ['AFNumber_Format(2, 0, 0, 0, "\\u0024", true);'] })
    assert.equal(r.format.currency, '$')
    assert.equal(commit(r, '1234.5').value, '$1,234.50')
  })
})

describe('date picker', () => {
  test('only formats with a calendar date get a picker', () => {
    assert.equal(ff.formatHasDate('dd-mmm-yyyy'), true)
    assert.equal(ff.formatHasDate('mm/yy'), true)
    assert.equal(ff.formatHasDate('h:MM tt'), false)
  })
  test('a picked day is written in the field format, keeping any time of day', () => {
    assert.equal(ff.pickedDateValue('2026-03-07', 'dd-mmm-yyyy', ''), '07-Mar-2026')
    assert.equal(ff.pickedDateValue('2026-03-07', 'm/d/yy h:MM tt', '1/1/26 9:30 pm', now), '3/7/26 9:30 pm')
    assert.equal(ff.pickedDateValue('', 'dd-mmm-yyyy', ''), null)
    assert.equal(ff.toIsoDate(new Date(2026, 0, 5)), '2026-01-05')
  })
})
