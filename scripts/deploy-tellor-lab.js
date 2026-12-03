// Node 22: npx hardhat run scripts/deploy-tellor-lab.js --network sepolia
// Prefix with DRY_RUN=true to estimate without broadcasting.
// Uses EVM_RPC_SEPOLIA and Hardhat vars TESTNET_PK; never prints credentials.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const hre = require("hardhat");

async function main() {
  if (process.env.DRY_RUN !== undefined && !["true", "false"].includes(process.env.DRY_RUN)) {
    throw new Error("DRY_RUN must be true or false");
  }
  const dryRun = process.env.DRY_RUN === "true";
  if (hre.network.name !== "sepolia") {
    throw new Error("Use --network sepolia");
  }

  // `hardhat run` compiles before executing this script; use that build.
  const artifact = await hre.artifacts.readArtifact("TellorLab");
  const provider = hre.ethers.provider;
  const network = await provider.getNetwork();
  if (network.chainId !== 11155111n) throw new Error("Expected Sepolia chain ID 11155111");
  const [signer] = await hre.ethers.getSigners();
  if (!signer) throw new Error("Set TESTNET_PK using Hardhat vars");
  const factory = await hre.ethers.getContractFactory("TellorLab", signer);
  const request = await factory.getDeployTransaction();
  const gas = await provider.estimateGas({ ...request, from: signer.address });
  const gasLimit = gas * 120n / 100n;
  const fees = await provider.getFeeData();
  if (fees.maxFeePerGas == null || fees.maxPriorityFeePerGas == null) {
    throw new Error("RPC did not supply EIP-1559 fee estimates");
  }
  const maxCost = gasLimit * fees.maxFeePerGas;
  const balance = await provider.getBalance(signer.address);
  console.log(JSON.stringify({
    chainId: network.chainId.toString(), deployer: signer.address,
    balanceETH: hre.ethers.formatEther(balance), estimatedGas: gas.toString(),
    maximumCostETH: hre.ethers.formatEther(maxCost), dryRun,
  }, null, 2));
  if (balance < maxCost) throw new Error("Insufficient Sepolia ETH for the maximum deployment cost");
  if (dryRun) return;

  const contract = await factory.deploy({
    gasLimit, maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  });
  const transaction = contract.deploymentTransaction();
  console.log("Deployment transaction:", transaction.hash);
  // Print the hash immediately so a confirmation failure can be investigated
  // without blindly rerunning the script and deploying another instance.
  const receipt = await transaction.wait(2);
  if (!receipt || receipt.status !== 1) throw new Error("Deployment was not successful");
  const address = await contract.getAddress();
  const code = await provider.getCode(address);
  if (code.toLowerCase() !== artifact.deployedBytecode.toLowerCase()) {
    throw new Error("Deployed runtime bytecode does not match the fresh build");
  }
  const result = {
    chainId: network.chainId.toString(), address, transactionHash: receipt.hash,
    blockNumber: receipt.blockNumber, deployer: signer.address,
    gasUsed: receipt.gasUsed.toString(), runtimeCodeHash: hre.ethers.keccak256(code),
    runtimeBytecodeMatches: true,
  };
  const receiptDir = fs.mkdtempSync(path.join(os.tmpdir(), "tellor-lab-deploy-"));
  fs.writeFileSync(path.join(receiptDir, "deployment.json"), JSON.stringify(result, null, 2) + "\n");
  console.log("Deployment receipt:", path.join(receiptDir, "deployment.json"));
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => {
  // RPC errors can contain credential-bearing URLs; do not dump raw errors.
  console.error("Deployment stopped:", error.code || error.name);
  process.exitCode = 1;
});
