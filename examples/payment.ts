/**
 * The first payment on the public test network. No node and no key from us. Test coins have no value.
 *   node examples/payment.ts [address]
 * The faucet gives coins to three addresses a day from one connection, so the example keeps its wallet in a file.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { QUACO, Testnet, Wallet } from "../src/index.ts";

const file = process.env.QUACO_KEY_FILE ?? "test-wallet.key";
if (!existsSync(file)) writeFileSync(file, Wallet.random().exportSeed(), { mode: 0o600, flag: "wx" });
const wallet = new Wallet(readFileSync(file, "utf8"));
const testnet = new Testnet();
console.log("wallet", wallet.address);

if ((await testnet.account(wallet.address)).balance < 2n * QUACO) {
  console.log("asking for test coins");
  await testnet.requestCoins(wallet.address);
}
const to = process.argv[2] ?? Wallet.random().address;
const { id, height } = await testnet.send(wallet, { type: "pay", outputs: [{ to, amount: QUACO }] });
console.log(`1 QUACO is final in block ${height}: ${testnet.url}/#/tx/${id.toUpperCase()}`);
console.log("balance", (await testnet.account(wallet.address)).balance, "uquaco");
