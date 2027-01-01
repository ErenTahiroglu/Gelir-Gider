# Make a safe fixture from a bank document

A fixture shows **where** text stands in a bank PDF. It does not show **what** the text says. It lets a person or an AI agent check that the reader understands the layout of a bank, without the document.

The tool runs on your computer only. It does not use the network. Do not give the original PDF to an AI agent, a website or an issue.

## 1. Install (one time)

Use a normal terminal, in the folder of this repository. You need Node 22.13 or later. `SHA` is the reviewed commit that the handoff names. These commands do not change your own checkout.

```sh
SHA=<the reviewed commit, 40 characters>
git fetch origin development
git worktree add --detach ~/bank-fixtures/tool "$SHA"
cd ~/bank-fixtures/tool
git rev-parse HEAD
npm ci --ignore-scripts
```

If `git worktree add` says that the commit is not valid, the commit is not on `development` yet.

`git rev-parse HEAD` must show the same 40 characters. `npm ci` is the only command here that uses the network. Keep your documents and results in `~/bank-fixtures`: `Desktop` and `Documents` can be copied to iCloud.

## 2. Try it with an invented document

On macOS, `sandbox-exec` blocks the network for the command. Define this short form one time in each terminal window:

```sh
fixture() {
  sandbox-exec -p '(version 1)(allow default)(deny network*)' \
    node --import tsx scripts/statement-fixture.ts "$@"
}
fixture --sample ~/bank-fixtures/sample.pdf
fixture ~/bank-fixtures/sample.pdf ~/bank-fixtures/sample.json
```

The last command must say `3 movements were read from the original`.

## 3. Use it with your documents

Use one document for each bank, and one more if you have a card statement and an account statement. Write the path of your PDF as the first value.

```sh
fixture "/path/to/ziraat.pdf"      ~/bank-fixtures/ziraat-1.json
fixture "/path/to/akbank.pdf"      ~/bank-fixtures/akbank-1.json
fixture "/path/to/yapi-kredi.pdf"  ~/bank-fixtures/yapi-kredi-1.json
fixture "/path/to/kuveyt-turk.pdf" ~/bank-fixtures/kuveyt-turk-1.json
fixture "/path/to/qnb.pdf"         ~/bank-fixtures/qnb-1.json
```

The name of the result tells which bank you use. If you do not want to say this, use `bank-a-1.json`. Do not put your name or a card number in the name.

- The tool does not write over a file that exists.
- If the PDF has a password, the tool stops with `PASSWORD`. Save a copy without a password in `~/bank-fixtures`, and delete the copy after the test.
- `NO_TEXT` means a scanned document. The app cannot read it.
- `the table was not read (...)` is also a useful result. The fixture then shows what the reader must learn.
- `Pages without text that can be read` gives the pages that are scanned, printed sideways or empty.
- `WARNING` means that the fixture is safe, but it does not show the layout fully.
- A damaged PDF can take more than one minute. Stop the command with Ctrl-C.

## 4. Check the result before you share it

1. Read the line `Words that stayed as printed`. It must contain only titles of a table, such as `Tarih`, `Tutar` and `Bakiye`, a total such as `Toplam`, or a currency such as `TL` and `USD`.
2. Open the file in a text editor, for example `open -e ~/bank-fixtures/ziraat-1.json`. It is plain text.
3. Search for your name, the name of your card, your card number, and a shop, a day and an amount that you know. There must be no result.
4. Share only the `.json` file. Keep the PDF.

| In the document | In the fixture |
| --- | --- |
| A word, also a general bank word such as `Kart` or `Ödeme` | `XXXX` |
| A title of a table column | The same word, only on a line that the reader takes for titles |
| A name with a title word in it, on a line of titles, such as `Mehmet Yatan` | `XXXX Yatan` |
| `Toplam`, `Devreden Bakiye` and similar, at the start of a text | The same words; the text after them is `XXXX` |
| A currency (`TL`, `USD`, `EUR`) or a sign such as `-`, `/` or `:` that stands alone | The same |
| An amount | `1.234,45` or `123,45`, with the sign and the form of the original |
| A date with digits, such as `05.01.2026` | A day in January 2090, in the form of the original |
| A date with a word, such as `05 Ocak 2026` | `XXXX` |
| A card number, IBAN, telephone number or e-mail | `XXXX` |

What a reader of the fixture can still learn:

- the layout, where the pages end, and the number of movements
- which amounts are 1,000 or more, which amounts are negative, and which amounts are in a foreign currency
- the approximate length of each text, in steps of 5 points
- if a text is printed with a space between its letters: the number of its letters
- if amounts stand in the middle of a column, not on one edge, or if the tool knows no title of the table: how many digits an amount has
- if a total and its amount are one text that stands on its right edge: how many digits the amount has
- why the reader refused the original, and the number of that line

If this is too much, do not share the file.

## 5. What a fixture proves

- A **synthetic** test proves only that the reader works on invented tables.
- A **fixture** proves that the reader finds the table of one real layout. Its amounts are invented, so its balances do not add up. The tool tests the balances on your original and writes only the result in the file.
- **Support for a bank** needs a fixture, a test from it, and your comparison of the totals with the original document.

No bank has verified support now. This includes Ziraat, Akbank, Yapı Kredi, Kuveyt Türk and QNB. The app says this on the screen. If a line is not clear, the app refuses the full document. It shows the lines of the table that it did not count as movements, and the pages on which it found no text. Compare the number of movements and the totals with the document each time.

A known limit: if one movement has three lines of text, and the day stands beside the middle line, the first line can go to the movement before it. The app refuses the document when the first movement of a page has this form. In the middle of a page it cannot see it. For the same reason it refuses a document that has a heading below the titles and movements of more than one line. Read the texts of the movements before you import them.
