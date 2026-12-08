# Native send fee quote: node half of #1165

Native-send confirmation quotes the gross fee (excluding the amount) in `response.data.transaction.attrs.total_fee`, in ledger units (OS after `osDenomination`, DEM before). `attrs.reference_block` is the chain tip the confirmation read. The quote reads the fee forks at the block this node last applied, the height the confirmation balance check reads them at; while a block commits, that can differ from `attrs.reference_block` by one. For send max, subtract the quote from the balance and confirm the resulting send. The quote is the total across the accounts that pay: for a linked (PQC) signer the amount and gas come from the ed25519 account and the distribution fee from `from`, so subtract each part from the account that pays it.

At default fees with `gasFeeSeparation` active and `feeBinding` dormant, a 100 DEM balance supports a 97 DEM send (3 DEM fee). A 98 DEM send based on the signed 2 DEM distribution fee is refused without charging balance or nonce; the refusal carries the quote. With `feeBinding` active as well (mainnet genesis), apply leaves the SDK gas edit out, so the quote is the signed 2 DEM distribution fee and the 98 DEM send is confirmed; a larger send is refused by the ingress balance check, whose message names the fee. Treasury senders must cover the gross fee even when they receive a share back.

## SDK follow-up

SDK up to and including 4.0.21 (latest when this was written) reads `gas_operation.fees ?? content.transaction_fee` for `demos.run.*` `feeDem` and `maxFee`; this node returns `gas_operation: null`.
With `gasFeeSeparation` active and `feeBinding` dormant, the SDK undercounts the charge by the gas edit (1 DEM at default fees), so a caller can exceed `maxFee`; with both active, the signed distribution fees it reads are the charge.
With it dormant, the SDK overcounts by the signed distribution fees (shows 2 DEM at default fees, while apply charges 1 DEM), so send max leaves funds behind.
Non-native transactions pay the SDK gas edit plus any debit their own type ships (for example the storage burn); `identity` pays no gas, and its shipped distribution fee is not a charge. `d402_payment` pays no gas either; before `txShapeBinding` it paid nothing, and under it the shipped `transaction_fee` is charged as for a native send (confirm, pool admission, the edit check and apply).
SDK users should read `attrs.total_fee` for display, send max and fee limits. [kynesyslabs/sdks](https://github.com/kynesyslabs/sdks) needs a follow-up before #1165 closes; historical transactions may lack a quote.

Signed `content.transaction_fee` describes distribution fees. The node quotes those fees only while `gasFeeSeparation` is active, plus the SDK gas edit unless `feeBinding` is active too. It removes client quotes and signs the validity response. Confirmation checks the sum of balance debits against each account charged by the signed and derived edits; apply and fork schedules are unchanged. The dormant `calculateCurrentGas()`/`defineGas()` path does not drive native sends.

Before `nonceIntegrity`, failed sends roll back fee and nonce. After it, `chargeFailure()` charges fee and nonce when affordable, otherwise only nonce. Reconfirm when balances, fees or forks change. No new parameters or migrations are needed; Docker Compose, `./run` and Bun use the existing loader.
