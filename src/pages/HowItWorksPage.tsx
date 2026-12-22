import type { ReactNode } from "react";
import PageTitle from "../components/ui/PageTitle";
import { FOCUS } from "../components/ui/styles";
import { usePageTitle } from "../hooks/usePageTitle";

const SOURCE = "https://github.com/secretli";
const FORMAT = "https://github.com/secretli/format/blob/main/spec/FORMAT.md";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-3">
      <h2 className="m-0 text-lead font-semibold tracking-[-0.01em] text-ink">{title}</h2>
      <div className="space-y-3 text-pretty text-body text-muted">{children}</div>
    </section>
  );
}

function Code({ children }: { children: ReactNode }) {
  return <code className="font-mono text-sm text-ink">{children}</code>;
}

function External({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={`rounded-sm text-ink underline decoration-accent decoration-2 underline-offset-4 ${FOCUS}`}
    >
      {children}
    </a>
  );
}

/**
 * What happens to a secret, in the order it happens. Every number and name
 * here is the one in the code: change the code, change this page.
 */
export default function HowItWorksPage() {
  usePageTitle("How it works");
  return (
    <div className="space-y-10">
      <PageTitle lead="Secretli never sees your secret. This is what happens instead, in order.">
        How it works
      </PageTitle>

      <Section title="The key never leaves your browser">
        <p>
          When you create a link, your browser draws a random 256-bit secret. From it, HKDF-SHA512
          derives everything else: the key that encrypts your text or files, the key for the
          metadata, the public ID the server files everything under, and the tokens that prove you
          may read or delete it.
        </p>
        <p>
          The secret itself goes only into the part of the link after <Code>#</Code>. Browsers never
          send that part to any server, not to this one and not to the one unfurling a link preview
          in your chat app.
        </p>
      </Section>

      <Section title="What the server stores">
        <p>
          Ciphertext, encrypted in your browser with XChaCha20-Poly1305. The file names and sizes
          come first, then the files, all in one stream sealed in chunks of 64 KiB that are bound to
          their position, so nothing can be reordered, dropped or cut off. Zeros pad the stream to
          at least 4 KiB, and beyond that by a few percent, so its size says little about what is
          inside. Next to it: the total size, when it was made and when it expires, both only to the
          minute, whether the link opens once, and hashes of the tokens.
        </p>
        <p>
          A reusable secret also gets a mark of whether someone other than you has opened it, but
          not when. Only a link to the secret can read it; that is how the owner link can tell you.
        </p>
        <p>
          When a one-time secret is opened, when a secret is deleted and when it expires, its link
          gets the same answer from then on as one that never existed, so not even the owner link
          can tell which of the three happened. Apart from a download still running and the backups
          below, nothing is left but the public ID, and only until the secret would have expired: it
          stays taken so that nobody can put a secret of their own under the same link.
        </p>
        <p>
          That is all. The server cannot read the content, cannot see the file names, and cannot
          tell a note from a file.
        </p>
        <p>
          What it does see is which part of the stream is read. Saving every file reads all of it.
          Saving only some of several reads only their part, which tells the server roughly where
          those files lie and how big they are, to about 64 KiB.
        </p>
      </Section>

      <Section title="Backups, metrics and logs">
        <p>
          The database is backed up continuously to object storage in another data center, and the
          backups are kept for a week, the oldest of them a day or two longer. They hold what the
          database holds, the encrypted metadata, the hashes and the times, but not the content,
          which is stored apart and not backed up. They also hold rows the server has already
          forgotten, and every change in them carries its exact time, so for that time the backups
          can tell when a secret was opened or deleted.
        </p>
        <p>
          The server counts requests per route and status and how long they took, how many secrets
          were made, how many are live and how many bytes they take up, so its operation can be
          watched. These are totals, sampled every 30 seconds, without IDs or addresses. They stay
          on the servers Secretli runs on and are kept for 15 days.
        </p>
        <p>
          The logs of the server and of the gateway in front of it stay there too, until newer lines
          push them out, and at the latest until a new version of the program that wrote them
          replaces it. They hold the kind of each request, its result and how long it took, but no
          addresses, no links and no IDs of secrets. Your address is only in the server's memory, to
          limit how much one address can ask for: it is forgotten a few minutes after your last
          request, and after large uploads at the latest after about four and a half hours.
        </p>
      </Section>

      <Section title="Opens once">
        <p>
          Links open once unless you choose otherwise. The moment the recipient opens one, the
          server marks it used and opens it for nobody else. Only the browser that opened it can ask
          again, in case the answer got lost on the way. For files, the download window stays open
          while the download is running and closes 15 minutes after its last request, never later
          than the secret would have expired; then the data is gone.
        </p>
        <p>
          Everything expires, from 5 minutes to 7 days after you made it: never sooner than you
          chose, and gone within about two minutes after. Times are kept to the minute, rounded up,
          and a cleanup runs every minute and removes what has run out. A download already under way
          at that moment may finish its last request.
        </p>
      </Section>

      <Section title="Passwords">
        <p>
          With a password, the key for the content is derived from the secret and the password
          together, using scrypt, in your browser, and so is the token the server asks for before it
          hands the content out. The password never leaves your browser. The server cannot tell a
          wrong password from a broken link, but it counts them: a secret takes 10 wrong passwords
          and is deleted at the tenth. Until then, trying does not use up a one-time secret.
        </p>
        <p>
          A password protects against someone who gets hold of the link, and only as well as it is
          strong. Ten tries are enough to guess a weak one, and someone who had the link and the
          server's stored data as well could try passwords without limit. Choose a long or random
          one, and send it another way than the link.
        </p>
      </Section>

      <Section title="The owner link">
        <p>
          Your owner link is the recipient's link with a deletion token after <Code>!</Code>. It
          opens the secret too, so keep it to yourself. What it adds is the right to delete the
          secret for everyone and, while a reusable secret lasts, word of whether someone has opened
          it. Once a secret is gone, the owner link says only that, like any other link to it.
        </p>
      </Section>

      <Section title="QR codes and codes">
        <p>
          The QR code is the link as an image; the other device reads it with its camera, in its own
          browser.
        </p>
        <p>
          The short code, a number and two words, hands a link to another device without typing it.
          The two browsers run a password-authenticated key exchange (CPace on ristretto255) with
          the two words as the password, prove to each other that they typed the same ones, and only
          then pass the link through the server, encrypted. The key for that comes from a second
          exchange as well, ML-KEM-768. Someone who records it all, the server included, would have
          to break both to read the link later, so a quantum computer that breaks the first is not
          enough. The server sees neither the words nor the link. A code is good for 10 minutes, and
          a wrong one gives nothing away.
        </p>
      </Section>

      <Section title="What you can check yourself">
        <p>
          The <External href={SOURCE}>source code</External> is public, including the page you are
          reading. The encrypted format is written down in{" "}
          <External href={FORMAT}>one document</External>, and this app and the command-line client
          implement it independently, each checked against the other's output. The images are built
          in the open, carry an SBOM and SLSA provenance, and are signed with cosign. The footer
          names the exact builds you are using, this app's and the server's, each linked to its
          commit. This page allows no scripts, styles or fonts from anywhere but this site, and
          sends no referrer when you follow a link out.
        </p>
      </Section>
    </div>
  );
}
