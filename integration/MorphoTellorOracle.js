const { unpauseSelection } = require("../test/helpers/unpauseSelection");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { loadFixture, time, setCode } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { expect } = require("chai");
const { ethers } = require("hardhat");
const h = require("../src/helpers/evmHelpers");

// Kept outside test/ so the normal suite does not require the sibling repository or Forge.
describe("Morpho adaptor - Real Shepherd integration", function () {
  let adaptorArtifact;
  before(function () {
    this.timeout(120000);
    const root = path.resolve(process.env.MORPHO_ADAPTER_ROOT || path.join(__dirname, "../../morpho-tellor-adapter"));
    // Build before reading bytecode, including when this file is run directly with Hardhat.
    // Foundry owns the adaptor's compiler settings; no source copies or pragma changes.
    execFileSync("forge", ["build", "--root", root], { stdio: "inherit", timeout: 110000 });
    adaptorArtifact = JSON.parse(fs.readFileSync(path.join(root, "out/MorphoTellorOracle.sol/MorphoTellorOracle.json"), "utf8"));
  });

  const unit = 10n ** 18n;
  const collateralPrice = 3000n * unit;
  const loanPrice = unit;
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const spotId = (asset) => ethers.keccak256(coder.encode(
    ["string", "bytes"], ["SpotPrice", coder.encode(["string", "string"], [asset, "usd"])]
  ));

  async function sources(bank, queryId, decimals = 18) {
    const primary = await (await ethers.getContractFactory("TellorTwapSource")).deploy(bank, queryId, decimals, 60, 30000);
    const backup = await (await ethers.getContractFactory("TellorSpotSource")).deploy(bank, queryId, decimals, 60);
    return { primary, backup };
  }

  async function fixture(feedDecimals = [18, 18]) {
    const [admin, outsider] = await ethers.getSigners();
    const ids = [spotId("eth"), spotId("usdc")];
    const validatorSet = await h.createTellorValset({ tellorChainId: "tellor-1" });
    const Bridge = await ethers.getContractFactory("TellorDataBridge");
    const bridge = await Bridge.deploy(admin.address, validatorSet.domainSeparator);
    await bridge.init(validatorSet.powerThreshold, validatorSet.timestamp, 21 * 86400, validatorSet.valsetHash,
      validatorSet.wallets[0].address, h.layerSign(validatorSet.checkpoint, validatorSet.wallets[0].privateKey));
    const Bank = await ethers.getContractFactory("TellorDataBank");
    const bank = await Bank.deploy(bridge.target, 43200, 600, 86400);
    const shepherdFactory = await (await ethers.getContractFactory("TellorShepherdFactory")).deploy();
    const shepherds = [];
    const sourcePairs = [];
    for (const [leg, id] of ids.entries()) {
      const pair = await sources(bank.target, id, feedDecimals[leg]);
      sourcePairs.push(pair);
      const config = [leg === 0 ? "ETH/USD" : "USDC/USD", feedDecimals[leg], pair.primary.target, pair.backup.target, admin.address,
        120, 300, 2000, 30, 90, 3600, true];
      const address = await shepherdFactory.createShepherd.staticCall(config, ethers.ZeroHash);
      await shepherdFactory.createShepherd(config, ethers.ZeroHash);
      shepherds.push(await ethers.getContractAt("TellorShepherd", address));
    }
    const Adaptor = new ethers.ContractFactory(adaptorArtifact.abi, adaptorArtifact.bytecode.object, admin);
    const f = { admin, outsider, ids, validatorSet, Bank, bank, shepherdFactory, shepherds, sourcePairs, Adaptor };
    f.oracle = await deployAdaptor(f, { decimals: [18, 6, ...feedDecimals] });
    return f;
  }

  async function deployAdaptor(f, { skew = 600, decimals = [18, 6, 18, 18] } = {}) {
    return f.Adaptor.deploy(f.shepherdFactory.target, f.shepherds[0].target, f.shepherds[1].target,
      skew, "Local Shepherd WETH/USDC", ...decimals);
  }

  async function relay(f, leg, value, timestamp, bank = f.bank) {
    const report = await h.prepareOracleData(f.ids[leg], coder.encode(["uint256"], [value]), f.validatorSet,
      { aggregateTimestamp: timestamp, attestationTimestamp: (await time.latest()) * 1000 });
    await bank.updateOracleData(report.attestData, report.currentValidatorSet, report.sigs);
  }

  async function relayWindow(f, leg, value, timestamp, bank = f.bank) {
    await relay(f, leg, value, timestamp - 30000, bank);
    await relay(f, leg, value, timestamp, bank);
  }

  async function primaryFixture() {
    const f = await fixture();
    f.startMs = (await time.latest() - 120) * 1000 + 17;
    for (const leg of [0, 1]) {
      const price = leg === 0 ? collateralPrice : loanPrice;
      await relay(f, leg, price, f.startMs);
      await relay(f, leg, price, f.startMs + 30000);
    }
    await time.increase(61);
    return f;
  }

  async function switchToBackup(f, leg, value) {
    const primaryPrice = leg === 0 ? collateralPrice : loanPrice;
    await relay(f, leg, primaryPrice * 3n / 2n, f.startMs + 40000);
    await time.increase(61);
    await f.shepherds[leg].connect(f.outsider).requestChallenge();
    await time.increase(30);
    await f.shepherds[leg].connect(f.outsider).executeChallenge();
    // Subsequent spot prices remain selected until an explicit recovery executes.
    const stamp = (await time.latest() - 1) * 1000 + 17;
    await relay(f, leg, value, stamp);
    const relayAt = await time.latest();
    await time.increaseTo(relayAt + 61);
    return [value, BigInt(stamp)];
  }

  for (const modes of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
    it(`prices collateral/loan source modes ${modes.join("/")} and preserves each source timestamp`, async function () {
      const f = await loadFixture(primaryFixture);
      const expected = [[collateralPrice, BigInt(f.startMs + 30000)], [loanPrice, BigInt(f.startMs + 30000)]];
      for (const leg of [0, 1]) {
        if (modes[leg]) expected[leg] = await switchToBackup(f, leg, leg === 0 ? 2900n * unit : 2n * unit);
        expect(await f.shepherds[leg].mode()).to.equal(modes[leg]);
      }
      for (const leg of [0, 1]) expect(await f.shepherds[leg].getCurrentValue()).to.deep.equal(expected[leg]);
      // Independent BigInt arithmetic has no 256-bit intermediate limit.
      expect(await f.oracle.price()).to.equal(expected[0][0] * 10n ** 24n / expected[1][0]);
    });
  }

  it("binds Shepherd addresses without requiring query IDs", async function () {
    const f = await loadFixture(primaryFixture);
    expect(await f.oracle.collateralShepherd()).to.equal(f.shepherds[0].target);
    expect(await f.oracle.loanShepherd()).to.equal(f.shepherds[1].target);
    for (const shepherd of f.shepherds) expect(shepherd.interface.hasFunction("queryId()")).to.equal(false);
    expect(await f.oracle.price()).to.equal(3000n * 10n ** 24n);
  });

  it("rejects genuine Shepherds registered only in a different factory", async function () {
    const f = await loadFixture(primaryFixture);
    for (const shepherd of f.shepherds) expect(await f.shepherdFactory.isShepherd(shepherd.target)).to.equal(true);
    const otherFactory = await (await ethers.getContractFactory("TellorShepherdFactory")).deploy();
    await expect(deployAdaptor({ ...f, shepherdFactory: otherFactory }))
      .to.be.revertedWithCustomError(f.oracle, "InvalidConfiguration");
  });

  for (const leg of [0, 1]) {
    it(`rejects registered Shepherd ${leg} used for both collateral and loan`, async function () {
      const f = await loadFixture(primaryFixture);
      const shepherd = f.shepherds[leg];
      expect(await f.shepherdFactory.isShepherd(shepherd.target)).to.equal(true);
      await expect(deployAdaptor({ ...f, shepherds: [shepherd, shepherd] }))
        .to.be.revertedWithCustomError(f.oracle, "InvalidConfiguration");
    });
  }

  it("rejects zero skew with genuine registered Shepherds", async function () {
    const f = await loadFixture(primaryFixture);
    await expect(deployAdaptor(f, { skew: 0 }))
      .to.be.revertedWithCustomError(f.oracle, "InvalidConfiguration");
  });

  for (const leg of [0, 1]) {
    for (const delta of [-1, 0, 1]) {
      it(`enforces primary age at 3600s ${delta >= 0 ? "+" : ""}${delta}ms on leg ${leg}`, async function () {
        const f = await loadFixture(fixture);
        const baseMs = (await time.latest() - 120) * 1000;
        for (const index of [0, 1]) {
          await relayWindow(f, index, index === 0 ? collateralPrice : loanPrice, baseMs - (index === leg ? delta : 0));
        }
        await time.increaseTo(baseMs / 1000 + 3600);
        if (delta > 0) await expect(f.oracle.price()).to.be.revertedWithCustomError(f.shepherds[leg], "SourceNotUsable");
        else expect(await f.oracle.price()).to.equal(3000n * 10n ** 24n);
      });
    }
    it(`propagates primary immaturity and pause from leg ${leg}`, async function () {
      const f = await loadFixture(fixture);
      const stamp = (await time.latest() - 120) * 1000;
      await relayWindow(f, 1 - leg, leg === 0 ? loanPrice : collateralPrice, stamp);
      await time.increase(61);
      await expect(f.oracle.price()).to.be.revertedWithCustomError(f.sourcePairs[leg].primary, "NoTwapData");
      await relayWindow(f, leg, leg === 0 ? collateralPrice : loanPrice, stamp);
      const relayAt = BigInt(await time.latest());
      await time.increaseTo(relayAt + 60n);
      await expect(f.oracle.price()).to.be.revertedWithCustomError(f.sourcePairs[leg].primary, "NoTwapData");
      await time.increase(1);
      expect(await f.oracle.price()).to.equal(3000n * 10n ** 24n);
      await f.shepherds[leg].pause();
      await expect(f.oracle.price()).to.be.revertedWithCustomError(f.shepherds[leg], "ShepherdPaused");
    });
    it(`propagates bank failure and pause in backup mode from leg ${leg}`, async function () {
      const f = await loadFixture(primaryFixture);
      await switchToBackup(f, leg, leg === 0 ? collateralPrice : loanPrice);
      expect(await f.oracle.price()).to.equal(3000n * 10n ** 24n);
      await f.shepherds[leg].pause();
      await expect(f.oracle.price()).to.be.revertedWithCustomError(f.shepherds[leg], "ShepherdPaused");
      await time.increase(120);
      await f.shepherds[leg].unpause(...await unpauseSelection(f.shepherds[leg]));
      await setCode(f.bank.target, "0x60006000fd");
      await expect(f.oracle.price()).to.be.reverted;
    });
    it(`ages backup leg ${leg} from aggregate time, including after repeated reads`, async function () {
      const f = await loadFixture(primaryFixture);
      const pair = await switchToBackup(f, leg, leg === 0 ? collateralPrice : loanPrice);
      // Keep the other leg one second younger so its age cannot mask this boundary.
      await relay(f, 1 - leg, leg === 0 ? loanPrice : collateralPrice, Number(pair[1] + 1000n));
      await time.increaseTo(pair[1] / 1000n + 3600n);
      expect(await f.shepherds[leg].getCurrentValue()).to.deep.equal(pair);
      expect(await f.oracle.price()).to.equal(3000n * 10n ** 24n);
      await time.increase(1);
      await expect(f.shepherds[leg].getCurrentValue()).to.be.revertedWithCustomError(f.shepherds[leg], "SourceNotUsable");
      await expect(f.oracle.price()).to.be.revertedWithCustomError(f.shepherds[leg], "SourceNotUsable");
    });
  }

  for (const skew of [1, 600]) {
    for (const olderLeg of [0, 1]) {
      for (const excess of [0, 1]) {
        it(`checks ${skew * 1000 + excess}ms cross-feed skew at ${skew}s limit with leg ${olderLeg} older`, async function () {
          const f = await loadFixture(fixture);
          const oracle = await deployAdaptor(f, { skew });
          const baseMs = (await time.latest() - 120) * 1000 + 17;
          for (const leg of [0, 1]) {
            await relayWindow(f, leg, leg === 0 ? collateralPrice : loanPrice,
              baseMs - (leg === olderLeg ? skew * 1000 + excess : 0));
          }
          await time.increase(61);
          // Both feeds are within 3600 seconds; only the skew differs between cases.
          if (excess) await expect(oracle.price()).to.be.revertedWithCustomError(oracle, "CrossFeedSkew");
          else expect(await oracle.price()).to.equal(3000n * 10n ** 24n);
        });
      }
    }
  }

  it("rejects excessive skew between a fresh backup spot report and an individually fresh primary", async function () {
    const f = await loadFixture(primaryFixture);
    const strict = await deployAdaptor(f, { skew: 60 });
    await switchToBackup(f, 0, collateralPrice);
    expect(await f.oracle.price()).to.equal(3000n * 10n ** 24n);
    await expect(strict.price()).to.be.revertedWithCustomError(strict, "CrossFeedSkew");
  });

  for (const leg of [0, 1]) {
    it(`rejects invalid timestamps and propagates source failures on leg ${leg}`, async function () {
      const f = await loadFixture(primaryFixture);
      await switchToBackup(f, leg, leg === 0 ? collateralPrice : loanPrice);
      const mock = await (await ethers.getContractFactory("PriceSourceMock")).deploy(f.ids[leg], 18);
      const value = leg === 0 ? collateralPrice : loanPrice;
      await mock.configureRead(value, f.startMs + 30000, 0);
      await f.shepherds[leg].proposeSourcesChange(f.sourcePairs[leg].primary.target, mock.target);
      await f.shepherds[leg].pause();
      await time.increase(300);
      await f.shepherds[leg].executeSourcesChange();
      await f.shepherds[leg].unpause(...await unpauseSelection(f.shepherds[leg]));
      // Fault injection at the common source boundary, without bypassing Shepherd.
      const uncheckedAgeOracle = await deployAdaptor(f, { skew: ethers.MaxUint256 / 1000n });
      await mock.configureRead(value, 0, 0);
      await expect(uncheckedAgeOracle.price()).to.be.revertedWithCustomError(f.shepherds[leg], "SourceNotUsable");
      await mock.configureRead(value, (BigInt(await time.latest()) + 10n) * 1000n, 0);
      await expect(uncheckedAgeOracle.price()).to.be.revertedWithCustomError(f.shepherds[leg], "SourceNotUsable");
      await mock.configureRead(0, f.startMs + 30000, 0);
      await expect(f.oracle.price()).to.be.revertedWithCustomError(f.shepherds[leg], "SourceNotUsable");
      await mock.configureRead(value, f.startMs + 30000, 1);
      await expect(f.oracle.price()).to.be.revertedWithCustomError(mock, "ReadUnavailable");
      for (const code of ["0x60006000fd", "0x60016000f3"]) {
        await setCode(mock.target, code);
        await expect(f.oracle.price()).to.be.reverted;
      }
    });
  }

  for (const example of [
    { label: "mixed token/feed decimals", prices: [3000n * 10n ** 8n, 2n * unit], decimals: [18, 6, 8, 18], scale: 10n ** 34n },
    { label: "rounding only at final division", prices: [10n, 3n], decimals: [18, 6, 18, 18], scale: 10n ** 24n },
    { label: "a 512-bit intermediate product", prices: [(1n << 191n) + 1n, (1n << 190n) + 3n], decimals: [18, 6, 18, 18], scale: 10n ** 24n },
    { label: "maximum supported scale", prices: [1n, 10n ** 18n], decimals: [0, 18, 0, 0], scale: 10n ** 54n },
  ]) {
    it(`computes ${example.label} from real primary reports`, async function () {
      const f = await fixture(example.decimals.slice(2));
      const oracle = await deployAdaptor(f, { decimals: example.decimals });
      const stamp = (await time.latest() - 120) * 1000 + 17;
      for (const leg of [0, 1]) await relayWindow(f, leg, example.prices[leg], stamp);
      await time.increase(61);
      expect(await oracle.price()).to.equal(example.prices[0] * example.scale / example.prices[1]);
    });
  }

  it("refuses a cross-rate that rounds to zero", async function () {
    const f = await loadFixture(fixture);
    const stamp = (await time.latest() - 120) * 1000;
    await relayWindow(f, 0, 1n, stamp);
    await relayWindow(f, 1, 10n ** 25n, stamp);
    await time.increase(61);
    await expect(f.oracle.price()).to.be.revertedWithCustomError(f.oracle, "ZeroPrice");
  });

  it("refuses an unrepresentable final result even though both primary prices are valid", async function () {
    const f = await fixture([0, 0]);
    const oracle = await deployAdaptor(f, { decimals: [0, 18, 0, 0] });
    const stamp = (await time.latest() - 120) * 1000;
    const collateral = (1n << 192n) - 1n;
    await relayWindow(f, 0, collateral, stamp);
    await relayWindow(f, 1, 1n, stamp);
    await time.increase(61);
    expect(collateral * 10n ** 54n).to.be.greaterThan(ethers.MaxUint256);
    await expect(oracle.price()).to.be.revertedWithCustomError(oracle, "MulDivOverflow");
  });

  it("keeps the adaptor address wiring through a paused source-pair migration and later recovery", async function () {
    const f = await loadFixture(primaryFixture);
    await switchToBackup(f, 0, 2900n * unit);
    const replacement = await f.Bank.deploy(await f.bank.dataBridge(), 43200, 600, 86400);
    await relayWindow(f, 0, 3100n * unit, f.startMs + 50000, replacement);
    const next = await sources(replacement.target, f.ids[0]);
    await f.shepherds[0].proposeSourcesChange(next.primary.target, next.backup.target);
    await f.shepherds[0].pause();
    await time.increase(300);
    await f.shepherds[0].executeSourcesChange();
    await expect(f.oracle.price()).to.be.revertedWithCustomError(f.shepherds[0], "ShepherdPaused");
    await f.shepherds[0].connect(f.outsider).requestRecovery();
    await time.increase(90);
    await f.shepherds[0].connect(f.outsider).executeRecovery();
    await expect(f.oracle.price()).to.be.revertedWithCustomError(f.shepherds[0], "ShepherdPaused");
    await f.shepherds[0].unpause(...await unpauseSelection(f.shepherds[0]));
    expect(await f.oracle.collateralShepherd()).to.equal(f.shepherds[0].target);
    expect(await f.oracle.price()).to.equal(3100n * 10n ** 24n);
  });
});
