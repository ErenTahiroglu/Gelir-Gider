# Make a safe fixture from a bank document

A fixture shows **where** text stands in a bank PDF. It does not show **what** the text says. It lets a person or an AI agent check that the reader understands the layout of a bank, without the document.

The tool runs on your computer only. It does not use the network. Do not give the original PDF to an AI agent, a website or an issue.

## 1. Install (one time)

Use a normal terminal, in the folder of this repository. You need Node 22.13 or later.

```sh
git switch development && git pull
npm ci --ignore-scripts
```

## 2. Try it with an invented document

```sh
node --import tsx scripts/statement-fixture.ts --sample ~/Desktop/sample.pdf
node --import tsx scripts/statement-fixture.ts ~/Desktop/sample.pdf ~/Desktop/sample.json
```

The second command must say `3 movements were read from the original`.

## 3. Use it with your document

On macOS, this form also blocks the network for the command:

```sh
sandbox-exec -p '(version 1)(allow default)(deny network*)' \
  node --import tsx scripts/statement-fixture.ts "/path/to/statement.pdf" ~/Desktop/bank-a-card.json
```

- Keep the PDF and the result outside the repository.
- Do not put your name or a card number in the name of the result.
- The tool does not write over a file that exists.
- If the PDF has a password, the tool stops with `PASSWORD`. Save a copy without a password on your computer, and delete the copy after the test.
- `NO_TEXT` means a scanned document. The app cannot read it.

## 4. Check the result before you share it

1. Read the line `Words that stayed as printed`. It must contain only general bank words, such as `Tarih`, `Tutar` and `Bakiye`.
2. Open the file in a text editor. It is plain text.
3. Search for your name, your bank, your card number and an amount that you know. There must be no result.

| In the document | In the fixture |
| --- | --- |
| A word that is not on the list of general bank words | `XXXX` |
| An amount | `1.234,45` or `123,45`, with the sign and the form of the original |
| A date | A day in January 2090, in the form of the original |
| A card number, IBAN, telephone number or e-mail | `XXXX` |

What a reader of the fixture can still learn: the layout, the number of movements, which amounts are 1,000 or more, which amounts are negative, and the approximate length of each text (in steps of 5 points). If this is too much, do not share the file.

## 5. What a fixture proves

- A **synthetic** test proves only that the reader works on invented tables.
- A **fixture** proves that the reader finds the table of one real layout.
- **Support for a bank** needs a fixture, a test from it, and your comparison of the totals with the original document.

No bank has verified support now. The app says this on the screen, and it takes all the movements of a document or none.
