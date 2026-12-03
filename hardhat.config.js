require("@nomicfoundation/hardhat-toolbox");
const { vars } = require("hardhat/config");

const testnetKey = vars.has("TESTNET_PK") ? vars.get("TESTNET_PK") : "";

module.exports = {
  solidity: {
    version: "0.8.19",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "paris",
      viaIR: false,
    },
  },
  networks: {
    sepolia: {
      url: process.env.EVM_RPC_SEPOLIA || "",
      chainId: 11155111,
      accounts: testnetKey ? [testnetKey.startsWith("0x") ? testnetKey : `0x${testnetKey}`] : [],
    },
    hardhat: {
      accounts: {
        mnemonic:
          "nick lucian brenda kevin sam fiscal patch fly damp ocean produce wish",
        count: 40,
      },
    },
  },
};
