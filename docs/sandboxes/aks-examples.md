# Sandboxes on AKS: Linux, Kata and Windows examples

This page shows what a sandbox can look like on Azure Kubernetes Service (AKS). It has three complete examples that you can copy and run. They are an ordinary Linux pod, a Linux pod in its own virtual machine (Kata), and a Windows pod.

PilotSwarm has no finished provider for AKS, because each cluster is different: its network, its storage and its machines. So you write it yourself, or your deployment already has one. This page shows what such a provider creates, as plain commands and YAML. The code of the provider is on the page [How to build a sandbox provider](./provider-guide.md). Read that page first, because it explains the calls that this page only names.

| Example | Choose it for | What separates it from other sandboxes |
|---|---|---|
| [Stock AKS](#stock-aks) | Your own people, and code that you trust | A container. The machine's kernel is shared |
| [AKS with Kata](#aks-with-kata) | Code that you do not trust | A virtual machine for each pod |
| [AKS with Windows](#aks-with-windows) | Trusted projects that need Windows | A container. The machine's kernel is shared |

**What we tested.** In December 2026, the pods, rights, network rules and the disk from this page ran on two test clusters. The folders came from our own file server there, and some names were different. We did not run these parts, so try them in a test subscription first:

- the `az` commands and the clean-up at the end,
- the shares of Azure Files, and the second volume that shows one share to the Workers,
- the script `start.sh`, which gives the secret its owner,
- the init container of the Windows example in the form that you see here,
- the folder test for Kata with exactly these commands. We ran the same steps with our own tools.

They follow the documentation of Microsoft and Kubernetes.

## Before you start

You need `kubectl`, the Azure CLI, and the right to create a cluster and to give roles in your subscription. All names with `contoso` are examples, so replace them with your own.

This page assumes that your Workers and your portal run in the same cluster, in the namespace `contoso-agents`. You can also test without them. Then an empty namespace with this name is enough, and the page tells you when to create it.

### One sandbox, two starts

What does your provider do in the cluster? Take sandbox 8, which has a disk. Its owner works in the morning, goes to lunch, and comes back:

1. In the morning, the first command arrives. Your provider creates the disk `disk-8` and the pod `sandbox-8-a1`.
2. At lunch, nobody uses the sandbox. Your provider deletes the pod and keeps the disk.
3. In the afternoon, the next command arrives. Your provider creates a new pod, `sandbox-8-a2`, with the same disk.
4. Next week, nobody needs the sandbox any more, and PilotSwarm releases it. Your provider deletes the disk too.

Two words from this story appear on the whole page:

- **An allocation is one start of a sandbox.** Here, `a1` is the first and `a2` is the second. One allocation is one pod, and a pod never comes back under an old name.
- **A record is a note of your provider** in the storage that PilotSwarm gives you. It says which pod and which disk belong to a sandbox, and which allocations are closed. The guide shows [how to write it](./provider-guide.md#keep-your-records).

```mermaid
sequenceDiagram
    participant Q as PilotSwarm
    participant P as Your provider
    participant K as Kubernetes
    Q->>P: acquire, sandbox 8, allocation a1
    P->>K: create disk-8 and the pod sandbox-8-a1
    K-->>P: the pod is ready
    P-->>Q: connected
    Q->>P: stop, allocation a1
    P->>K: delete the pod sandbox-8-a1, keep disk-8
    K-->>P: the pod is gone
    P-->>Q: confirmed
    Q->>P: acquire, sandbox 8, allocation a2
    P->>K: create the pod sandbox-8-a2 with disk-8
    Q->>P: stop, allocation a2
    P->>K: delete the pod sandbox-8-a2
    Q->>P: release, sandbox 8
    P->>K: delete disk-8
```

Your provider does this while people work. The commands on this page do the same by hand, so that you can test your cluster before you write any code:

| Call | What your provider does in the cluster | The same by hand |
|---|---|---|
| `acquire`, to run a command | Creates the pod, and waits for the tool program. The first time, it creates the disk before | `kubectl create -f disk-pod.yaml` |
| `acquire`, to ask about an old command | Connects to the pod that is there, and creates nothing | |
| `stop` | Closes the allocation, deletes the pod and keeps the disk. Confirms only when the pod is [gone](#what-to-watch) | `kubectl delete pod sandbox-8-a1` |
| `release` | Deletes the disk claim, but never a folder claim | `kubectl delete pvc disk-8` |
| `releaseSession` | Nothing. The tool program ends the commands of this session | |
| `sweep` | Lists its pods and disk claims, and deletes those that its records call released | `kubectl get pods,pvc -l app=sandbox` |

Add `-n contoso-sandboxes` to each command in this table. Your provider sends the same requests to the Kubernetes API.

A stop also closes an allocation that your provider never saw, because its start can still arrive later. That late start must fail. The guide explains [this promise](./provider-guide.md#what-each-side-promises).

### The pod and its secret

Each pod needs a secret, for example a key, so that only your Workers can give it commands. Who deletes this secret when the pod is gone? Your provider cannot do it, because this page gives it no right to delete secrets. Kubernetes does it, if the secret names the pod as its [owner](https://kubernetes.io/docs/concepts/overview/working-with-objects/owners-dependents/).

So the order is: first the pod, then its secret. The secret needs the `uid` of the pod, and Kubernetes gives this ID only when the pod exists. Until the secret is there, the pod waits in the state `ContainerCreating`. This script does both steps:

```bash
# start.sh: creates the pod from a file, and then its secret. The file is the first argument
set -e
N=contoso-sandboxes
POD=$(kubectl create -f "$1" -o name)                               # for example pod/sandbox-5-a1
ID=$(kubectl get -n $N "$POD" -o jsonpath='{.metadata.uid}')
kubectl create -f - <<EOF
apiVersion: v1
kind: Secret
metadata:
  name: ${POD#pod/}
  namespace: $N
  labels: { app: sandbox }
  ownerReferences: [{ apiVersion: v1, kind: Pod, name: ${POD#pod/}, uid: $ID }]
stringData: { key: replace-me }
EOF
```

The key in this script is only a placeholder. A command of the agent can read every file that the tool program can read. So put only three things into the pod: its own key, its own certificate, and the public certificate authority of your Workers. The private key of a Worker must stay outside, because it opens every sandbox. The provider guide shows [the code for both sides](./provider-guide.md#both-sides-prove-who-they-are).

**The images on this page contain no tool program.** They are small public images that only wait, which is enough to test the cluster. Later, use your own image and start your tool program in `command`.

## Prepare the cluster

You do this part once. Afterwards, your provider only adds and removes pods, secrets and disk claims.

### Create two resource groups

The first group holds the cluster. The second one holds the files of your people, so that they do not depend on the cluster. The section about the [folders](#create-the-folders-of-a-session) explains why.

```bash
az group create --name contoso-rg --location westus3
az group create --name contoso-files-rg --location westus3
```

### Create the cluster with network rules

Network rules decide which addresses a sandbox can reach. They need a [policy engine](https://learn.microsoft.com/en-us/azure/aks/use-network-policies). Without one, the cluster accepts your rules and then ignores them, so every sandbox would be open. You choose the engine when you create the cluster.

Run only one of the next two commands. If you need only Linux and Kata, use Cilium:

```bash
az aks create --resource-group contoso-rg --name contoso-aks --generate-ssh-keys \
  --network-plugin azure --network-plugin-mode overlay --network-dataplane cilium
```

If you also want Windows, use Calico, because Cilium does not support Windows machines:

```bash
az aks create --resource-group contoso-rg --name contoso-aks --generate-ssh-keys \
  --network-plugin azure --network-plugin-mode overlay --network-policy calico
```

Now connect `kubectl` to the new cluster. The second command prints the name of the cluster that your next commands will change, so check it:

```bash
az aks get-credentials --resource-group contoso-rg --name contoso-aks
kubectl config current-context
```

If your Workers do not run in this cluster yet, create their namespace now: `kubectl create namespace contoso-agents`.

Kata needs Kubernetes 1.27 and version 2.80 of the Azure CLI, or newer. Windows Server 2025 needs Kubernetes 1.32 or newer.

### Create the namespace, rights, network rules and quota

All sandboxes live in one namespace. The following file creates it and closes everything that a sandbox does not need. It lets the Workers and the portal in, but only from the namespace `contoso-agents`, and only pods with a special label.

```yaml
# common.yaml
apiVersion: v1
kind: Namespace
metadata:
  name: contoso-sandboxes
  labels:
    pod-security.kubernetes.io/enforce: restricted
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: sandbox-provider, namespace: contoso-sandboxes }
rules:
  - { apiGroups: [""], resources: [pods, persistentvolumeclaims], verbs: [create, get, list, delete] }
  - { apiGroups: [""], resources: [secrets], verbs: [create] }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: sandbox-provider, namespace: contoso-sandboxes }
roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: sandbox-provider }
subjects:
  - { kind: ServiceAccount, name: pilotswarm-worker, namespace: contoso-agents }
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: { name: sandboxes, namespace: contoso-sandboxes }
spec:
  podSelector: {}                    # all pods here. What is not listed below is closed
  policyTypes: [Ingress, Egress]
  ingress:
    - from:                          # only the Workers and the portal, only to the tool program
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: contoso-agents } }
          podSelector: { matchLabels: { contoso.com/sandbox-client: "true" } }
      ports: [{ protocol: TCP, port: 8443 }]
  egress:
    - to:                            # the name service of the cluster
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }
          podSelector: { matchLabels: { k8s-app: kube-dns } }
      ports: [{ protocol: UDP, port: 53 }, { protocol: TCP, port: 53 }]
    - to:                            # your proxy with the list of allowed sites
        - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: contoso-egress } }
          podSelector: { matchLabels: { app: egress-proxy } }
      ports: [{ protocol: TCP, port: 3128 }]
---
apiVersion: v1
kind: ResourceQuota
metadata: { name: sandboxes, namespace: contoso-sandboxes }
spec:
  hard:
    pods: "20"
    requests.cpu: "40"
    requests.memory: 120Gi
    persistentvolumeclaims: "40"
    requests.storage: 4Ti
```

Apply the file, and check that the Worker can create pods here but cannot read secrets:

```bash
kubectl apply -f common.yaml
W=system:serviceaccount:contoso-agents:pilotswarm-worker
kubectl auth can-i create pods -n contoso-sandboxes --as $W     # yes
kubectl auth can-i get secrets -n contoso-sandboxes --as $W     # no
kubectl auth can-i create pods -n default --as $W               # no
```

The last three commands act as the account of the Worker. You need the rights of a cluster administrator for this.

**Give your Workers and your portal the label.** The network rule above lets in only pods with `contoso.com/sandbox-client: "true"`. Without this label, every check on this page still passes, but later no Worker reaches a sandbox. Add it to the pod template of both Deployments:

```yaml
spec:
  template:
    metadata:
      labels: { contoso.com/sandbox-client: "true" }     # add this to the labels that are there
```

This command must then list all your Workers and your portal:

```bash
kubectl get pods -n contoso-agents -l contoso.com/sandbox-client=true
```

Some more points about this file:

- **The cluster refuses unsafe pods.** The level `restricted` is the strictest [security level for pods](https://kubernetes.io/docs/concepts/security/pod-security-standards/). A pod that runs as root or asks for more rights does not start.
- **You must bring a proxy.** This page installs none, and without one a sandbox reaches no website at all. The rule expects it in the namespace `contoso-egress`, with the label `app: egress-proxy` and the port 3128. The proxy holds the list of allowed sites. Tell the tools its address, for example with `HTTPS_PROXY`.
- **Put no other secret into this namespace.** The Worker cannot read secrets back. But anybody who can create a pod can mount every secret of the namespace into it.
- **No pod gets a service account token.** With such a token, a command of the agent could talk to the cluster.
- **Can a pod start before the rules work?** Kubernetes says that this [can happen](https://kubernetes.io/docs/concepts/services-networking/network-policies/). In our tests, 19 Linux pods, ordinary and Kata, were closed from their first attempt on. Windows pods were not, so the [Windows example](#aks-with-windows) waits for the rules.
- **The machine has an identity too.** A command could ask for it at the address `169.254.169.254`. The rules close this address, as [Microsoft recommends](https://learn.microsoft.com/en-us/azure/aks/operator-best-practices-cluster-security).
- **The quota protects your bill.** It stops a faulty program from filling the cluster. When it is full, throw `SANDBOX_BUSY`. It does not count the local disks of the machines.

**If your Workers run outside this cluster,** they need a private way in. In this kind of network, [nobody outside can reach a pod by its address](https://learn.microsoft.com/en-us/azure/aks/concepts-network-azure-cni-overlay). Use an internal load balancer with a gateway that finds the right pod, or a flat network. A rule with `ipBlock` permits the traffic, but it does not create the way.

### Create the folders of a session

Alice asks her agent to change a file. The agent works in a sandbox, and Alice looks at the file in the portal. How can both see the same file?

The files lie on one network share, outside the sandbox. Each person has one folder on it, and two kinds of pods use the share:

| Pod | What it mounts | Where Alice's files are in this pod |
|---|---|---|
| A Worker or the portal | The whole share, at `/ws/home` | `/ws/home/users/alice` |
| A sandbox of Alice | Only the folder `users/alice`, at `/ws/home` | `/ws/home` |
| A sandbox of Bob | Only the folder `users/bob`, at `/ws/home` | Not there |

**Your provider must choose the right folder.** Kubernetes knows nothing about persons, and it mounts every folder that a pod names. A mistake here shows one person the files of another. Your [workspace provider](../developer/building/workspace-providers.md) decides who gets which folder, and your sandbox provider mounts exactly this one.

**Keep the share outside the cluster's own resource group.** AKS puts everything that it creates into a second group, whose name begins with `MC_`. When somebody deletes the cluster, AKS [deletes this group with everything in it](https://learn.microsoft.com/en-us/azure/aks/faq). A share there would be lost, also with `reclaimPolicy: Retain`. The line `resourceGroup` below puts it into the group `contoso-files-rg` instead. The cluster needs a role there, and a lock protects the group from a wrong command:

```bash
ID=$(az aks show --resource-group contoso-rg --name contoso-aks --query identity.principalId --output tsv)
az role assignment create --assignee-object-id "$ID" --assignee-principal-type ServicePrincipal \
  --role Contributor --scope "$(az group show --name contoso-files-rg --query id --output tsv)"
az lock create --name keep-files --resource-group contoso-files-rg --lock-type CanNotDelete
```

Now create the share. In Kubernetes, a request for storage is a **claim**, and the storage itself is a **volume**. This claim creates an [Azure Files share with NFS](https://learn.microsoft.com/en-us/azure/aks/create-volume-azure-files). Its smallest size is 100 GiB, and you pay for the full size even while the share is empty.

```yaml
# folders.yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata: { name: contoso-folders }
provisioner: file.csi.azure.com
parameters: { protocol: nfs, skuName: Premium_LRS, resourceGroup: contoso-files-rg }
mountOptions: [acdirmin=1, acdirmax=1]   # a file that somebody renamed or deleted is right everywhere after 1 second
reclaimPolicy: Retain                    # keep people's files when a claim is deleted
allowVolumeExpansion: true
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: folders, namespace: contoso-sandboxes }
spec:
  accessModes: [ReadWriteMany]
  storageClassName: contoso-folders
  resources: { requests: { storage: 100Gi } }
```

**Show the same share to the Workers.** A claim belongs to one namespace, and a second claim of this class would create a second, empty share. So the namespace of the Workers gets a volume that names the existing share. This script reads the name of the share and creates that volume with its claim. It also starts a small pod, `look`, that sees the share as a Worker does:

```bash
# worker-folders.sh
set -e
kubectl apply -f folders.yaml
kubectl wait -n contoso-sandboxes --for=jsonpath='{.status.phase}'=Bound pvc/folders --timeout=10m
PV=$(kubectl get pvc -n contoso-sandboxes folders -o jsonpath='{.spec.volumeName}')
IFS='#' read -r GROUP ACCOUNT SHARE REST <<< "$(kubectl get pv "$PV" -o jsonpath='{.spec.csi.volumeHandle}')"
kubectl apply -f - <<EOF
apiVersion: v1
kind: PersistentVolume
metadata: { name: folders-agents }
spec:
  capacity: { storage: 100Gi }
  accessModes: [ReadWriteMany]
  persistentVolumeReclaimPolicy: Retain
  storageClassName: ""
  claimRef: { namespace: contoso-agents, name: folders }
  mountOptions: [acdirmin=1, acdirmax=1]
  csi:
    driver: file.csi.azure.com
    volumeHandle: "$GROUP#$ACCOUNT#$SHARE"
    volumeAttributes: { protocol: nfs, resourceGroup: "$GROUP", storageAccount: "$ACCOUNT", shareName: "$SHARE" }
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: folders, namespace: contoso-agents }
spec:
  accessModes: [ReadWriteMany]
  storageClassName: ""
  volumeName: folders-agents
  resources: { requests: { storage: 100Gi } }
---
apiVersion: v1
kind: Pod
metadata: { name: look, namespace: contoso-agents }
spec:
  nodeSelector: { kubernetes.io/os: linux }
  securityContext: { runAsUser: 1000, runAsGroup: 1000 }
  containers:
    - name: look
      image: mcr.microsoft.com/azurelinux/base/core:3.0
      command: [bash, -c, "trap 'exit 0' TERM; sleep infinity & wait"]
      volumeMounts: [{ name: home, mountPath: /ws/home }]
  volumes: [{ name: home, persistentVolumeClaim: { claimName: folders } }]
EOF
kubectl wait -n contoso-agents --for=condition=Ready pod/look --timeout=10m
kubectl exec -n contoso-agents look -- mkdir -p /ws/home/users/alice
```

Run it once with `bash worker-folders.sh`. The last line creates the folder of Alice. Later, your workspace provider does this for each new person. It must happen before the first sandbox starts. Otherwise, Kubernetes creates the missing folder itself, and it then belongs to the user root.

Now add the share to your Workers and your portal. They need the same two lines as the pod `look`: the volume with the claim `folders`, and its mount at `/ws/home`.

## Stock AKS

This example runs each sandbox as an ordinary pod, on machines that only sandboxes use. It is the simplest profile and the fastest to start.

```bash
az aks nodepool add --resource-group contoso-rg --cluster-name contoso-aks \
  --name linux --os-sku AzureLinux --node-vm-size Standard_D4ads_v6 \
  --enable-cluster-autoscaler --node-count 1 --min-count 0 --max-count 5 \
  --labels contoso.com/pool=linux --node-taints contoso.com/sandbox=true:NoSchedule
```

The taint keeps other pods away from these machines, and the label brings the sandboxes there. This keeps your cluster in order, but it does not protect one sandbox from another.

```yaml
# stock-aks.yaml
apiVersion: v1
kind: Pod
metadata:
  name: sandbox-5-a1                 # the sandbox and its allocation
  namespace: contoso-sandboxes
  labels: { app: sandbox, contoso.com/sandbox: "5", contoso.com/allocation: a1 }
  annotations: { cluster-autoscaler.kubernetes.io/safe-to-evict: "false" }
spec:
  automountServiceAccountToken: false
  enableServiceLinks: false
  restartPolicy: Never
  # runtimeClassName: kata-vm-isolation     (only for the Kata example)
  nodeSelector: { contoso.com/pool: linux }
  tolerations: [{ key: contoso.com/sandbox, value: "true", effect: NoSchedule }]
  securityContext:
    runAsNonRoot: true
    runAsUser: 1000
    runAsGroup: 1000
    seccompProfile: { type: RuntimeDefault }
  containers:
    - name: tools
      image: mcr.microsoft.com/azurelinux/base/core:3.0
      command: [bash, -c, "trap 'exit 0' TERM; sleep infinity & wait"]
      workingDir: /ws/home
      env: [{ name: HOME, value: /tmp }]
      resources:
        requests: { cpu: "1", memory: 2Gi }
        limits: { cpu: "2", memory: 2Gi }
      securityContext:
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        capabilities: { drop: [ALL] }
      volumeMounts:
        - { name: folder, mountPath: /ws/home, subPath: users/alice }   # only the folder of this person
        - { name: tmp, mountPath: /tmp }
        - { name: key, mountPath: /run/key, readOnly: true }
  volumes:
    - { name: folder, persistentVolumeClaim: { claimName: folders } }
    - { name: tmp, emptyDir: { sizeLimit: 10Gi } }
    - { name: key, secret: { secretName: sandbox-5-a1 } }
```

**Check the pod.** This script shows that the pod runs, is not root and can write in its folder. It also tries three addresses:

```bash
# check-linux.sh: the name of the pod is the first argument
kubectl wait -n contoso-sandboxes --for=condition=Ready "pod/$1" --timeout=10m
kubectl exec -n contoso-sandboxes "$1" -- bash -c '
  id -u; echo hello > /ws/home/hello.txt && cat /ws/home/hello.txt
  ls /var/run/secrets/kubernetes.io 2>/dev/null || echo "no token"
  for a in kube-dns.kube-system.svc.cluster.local/53 169.254.169.254/80 1.1.1.1/443; do
    timeout 3 bash -c "</dev/tcp/$a" 2>/dev/null && echo "$a open" || echo "$a closed"
  done'
```

```bash
bash start.sh stock-aks.yaml
bash check-linux.sh sandbox-5-a1
kubectl exec -n contoso-agents look -- cat /ws/home/users/alice/hello.txt     # hello: a Worker sees the same file
kubectl delete -f stock-aks.yaml
kubectl get secret -n contoso-sandboxes sandbox-5-a1                          # after some seconds: not found
```

The script `check-linux.sh` should print this:

```text
1000
hello
no token
kube-dns.kube-system.svc.cluster.local/53 open
169.254.169.254/80 closed
1.1.1.1/443 closed
```

The first address must be open. If it is closed too, the pod has no network at all, and the other two lines prove nothing.

**Describe the profile.** Your provider returns this object from `listProfiles`. The times on this page are examples, so measure your own. The texts also assume that your proxy opens the package sites.

```js
// profiles.mjs
export const linux = {
  profileId: "linux", revision: "1", label: "Linux",
  accessSummary: "Own container on a shared Linux machine. Reaches the package sites only.",
  whenToChoose: "For most work: builds, tests and scripts with code that you trust.",
  whatToExpect: [
    "The first command takes about 5 seconds, or some minutes when no machine runs.",
    "Your folders stay. Everything else, such as /tmp, is gone after a stop.",
    "2 processors and 2 GiB of memory. It reaches the package sites, and no database.",
  ],
  modes: ["dedicated", "shared"], available: true, programs: ["bash"],
  supportsBackground: true, idleTimeoutSeconds: 1800,
  agentInstructions: "Only the session folders stay after a stop. Commit your work.",
};
```

**What this example does not protect.** All pods on a machine share its kernel, and Microsoft does not call that [a border against hostile code](https://learn.microsoft.com/en-us/virtualization/windowscontainers/manage-containers/container-security). A fault in the kernel can open the way to the sandboxes of other people. For code that you do not trust, use Kata.

## AKS with Kata

Here, each pod runs in a small virtual machine with a kernel of its own. AKS calls this [Pod Sandboxing](https://learn.microsoft.com/en-us/azure/aks/use-pod-sandboxing). The namespace, the rights, the network rules and the folders stay as they are.

```bash
az aks nodepool add --resource-group contoso-rg --cluster-name contoso-aks \
  --name kata --os-sku AzureLinux --workload-runtime KataVmIsolation --node-vm-size Standard_D4ads_v6 \
  --enable-cluster-autoscaler --node-count 1 --min-count 0 --max-count 5 \
  --labels contoso.com/pool=kata --node-taints contoso.com/sandbox=true:NoSchedule
```

The machine type must be of generation 2 and support nested virtualization. FIPS, Trusted Launch and Arm64 do not work with it.

The pod differs from the first example in only four things: its name, the runtime class, the pool and the memory. This command makes the new file from the old one:

```bash
sed -e 's/sandbox-5/sandbox-6/' -e 's/sandbox: "5"/sandbox: "6"/' \
  -e 's/# runtimeClassName: kata-vm-isolation .*/runtimeClassName: kata-vm-isolation/' \
  -e 's/pool: linux/pool: kata/' -e 's/memory: 2Gi/memory: 4Gi/g' stock-aks.yaml > aks-with-kata.yaml
```

**Check the pod.** The script from the first example works here too. After it, compare the kernel in the pod with the kernel of the machine. They must be different.

```bash
bash start.sh aks-with-kata.yaml
bash check-linux.sh sandbox-6-a1
kubectl exec -n contoso-sandboxes sandbox-6-a1 -- uname -r
kubectl get node "$(kubectl get pod -n contoso-sandboxes sandbox-6-a1 -o jsonpath='{.spec.nodeName}')" \
  -o jsonpath='{.status.nodeInfo.kernelVersion}{"\n"}'
kubectl get runtimeclass kata-vm-isolation -o jsonpath='{.overhead.podFixed}{"\n"}'
```

Keep this pod for [the next test](#test-the-shared-folder-with-kata).

In our test in December 2026, the three commands after `check-linux.sh` gave these answers. The third line is the extra memory of each Kata pod:

```text
6.18.58.mshv1-2.azl3
6.18.58.mshv2-3.azl3
{"memory":"600Mi"}
```

### Plan the size

Kata [counts memory and processors in another way](https://learn.microsoft.com/en-us/azure/aks/considerations-pod-sandboxing), so do not copy the numbers of your ordinary pods:

- **The memory limit is the size of the virtual machine.** Its kernel uses a part of it. Without a limit, the machine gets only 512 MiB.
- **The processor limit is rounded up** to whole processors.
- **Each pod costs more than its limit.** The scheduler and your quota add the extra memory, here 600 MiB for each pod.

### Test the shared folder with Kata

Can a Kata sandbox read a file that somebody replaced outside? In our tests, it could not. The portal and Git save a file in two steps: they write a new file, and then they give it the old name. When this happened twice before the sandbox looked again, it got `Stale file handle`. The error did not go away by itself, and every Git command failed.

Try it on your cluster, with the Kata pod that still runs. The pod `look` plays the Worker:

```bash
box()    { kubectl exec -n contoso-sandboxes sandbox-6-a1 -- bash -c "$1"; }
worker() { kubectl exec -n contoso-agents look -- bash -c "cd /ws/home/users/alice && $1"; }

worker 'echo one > note.txt'
box    'cat /ws/home/note.txt'                                                              # one
worker 'for t in two three; do echo $t > note.new && mv note.new note.txt; done'
sleep 5
box    'cat /ws/home/note.txt'                                                              # three, or "Stale file handle"
kubectl delete -f aks-with-kata.yaml
```

If the last line says `three`, your machines do not have this problem. If it says `Stale file handle`, you have two choices:

- **Keep the work away from the shared folder.** Give each sandbox [a disk of its own](#a-disk-for-each-sandbox), and let agents clone and build there. They copy only results to the shared folder. This needs no change of the machines.
- **Change a setting on each Kata machine.** The program `virtiofsd` brings the folders into the virtual machine. With its options `--inode-file-handles=prefer` and `--modcaps=+dac_read_search`, this test passed for us. AKS has no switch for them. You need a DaemonSet that runs as root and edits the Kata settings on the machine, and Microsoft [does not support such changes](https://learn.microsoft.com/en-us/azure/aks/support-policies). A new machine can take its first pod before the change is there, and an upgrade can bring the old setting back. So run the test again after each upgrade.

Two more effects of `virtiofsd` need no test, but your agents must know them:

- **Many small files are slow.** Builds take longer, and most of all in the shared folders. Let agents build in `/tmp` or on the disk.
- **File locks end at the virtual machine.** A Kata pod and a Worker did not see each other's locks in our tests, and neither did two Kata pods. A shared SQLite database lost writes without any error. So use a database or a build folder from one place at a time. Tell agents in `agentInstructions` to use a Git worktree each.

**Check the end of the pod as well.** In our tests, the small start program `tini` got no end signal in a Kata pod, and the pod ended at once. With `dumb-init` or Node.js as the first process, the signal arrived. A tool program that must save something at the end depends on this.

**Describe the profile:**

```js
// profiles.mjs, second part
export const kata = {
  profileId: "kata", revision: "1", label: "Linux with its own kernel",
  accessSummary: "Own virtual machine with its own kernel. Reaches the package sites only.",
  whenToChoose: "For code that you do not trust, for example a package or a repository that you do not know.",
  whatToExpect: [
    "The first command takes about 10 seconds, or some minutes when no machine runs.",
    "Your folders stay. Everything else, such as /tmp, is gone after a stop.",
    "Builds with many small files are slower than in the profile Linux.",
  ],
  modes: ["dedicated", "shared"], available: true, programs: ["bash"],
  supportsBackground: true, idleTimeoutSeconds: 1800,
  agentInstructions: "Build in /tmp and copy results to the session folder. Only the session folders stay after a stop. "
    + "If several agents work in one clone, each uses its own git worktree: file locks do not reach from one Kata sandbox to another.",
};
```

**What this example does not protect.** The virtual machine [isolates only the compute](https://learn.microsoft.com/en-us/azure/aks/concepts-pod-sandboxing). The network, the folders and the cluster are as open as you leave them. So the network rules and rights from the first part stay as important as before.

## AKS with Windows

Use this example when a project needs Windows itself, for example for the .NET Framework. It needs a cluster with Calico.

```bash
az aks nodepool add --resource-group contoso-rg --cluster-name contoso-aks \
  --name win --os-type Windows --os-sku Windows2025 --enable-fips-image --node-vm-size Standard_D4ads_v6 \
  --enable-cluster-autoscaler --node-count 1 --min-count 0 --max-count 3 \
  --labels contoso.com/pool=win --node-taints contoso.com/sandbox=true:NoSchedule
```

- **The name of the pool** can have [at most six characters](https://learn.microsoft.com/en-us/azure/aks/windows-vs-linux-containers).
- **The image must fit the machine.** A `Windows2025` pool needs an image with the tag `ltsc2025`. AKS [supports no images of another version](https://learn.microsoft.com/en-us/azure/aks/windows-best-practices).
- **Microsoft recommends** [Windows Server 2025](https://learn.microsoft.com/en-us/azure/aks/windows-best-practices). Its pools need the option `--enable-fips-image`.
- **Test the network rules yourself.** Microsoft's [table of policy engines](https://learn.microsoft.com/en-us/azure/aks/use-network-policies) names Calico for Windows Server 2019 and 2022, but not for 2025. If the check below fails, use `Windows2022` and `ltsc2022`. AKS supports that version until June 2028.

**Create the folder.** Windows cannot use the NFS share of the Linux examples. It also [cannot mount only one folder of a share](https://kubernetes.io/docs/concepts/storage/windows-storage/) with `subPath`. So each person needs a share of their own, here for Alice. You create it once for each person, and never in `acquire`:

```yaml
# folders-windows.yaml
apiVersion: v1
kind: Namespace
metadata: { name: contoso-storage }
---
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata: { name: contoso-folders-win }
provisioner: file.csi.azure.com
parameters: { protocol: smb, skuName: Standard_LRS, secretNamespace: contoso-storage, resourceGroup: contoso-files-rg }
reclaimPolicy: Retain                # keep people's files when a claim is deleted
allowVolumeExpansion: true
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata: { name: folders-alice-win, namespace: contoso-sandboxes }
spec:
  accessModes: [ReadWriteMany]
  storageClassName: contoso-folders-win
  resources: { requests: { storage: 10Gi } }
```

This share uses SMB, which needs the key of the storage account. The storage driver saves the key as a secret. With `secretNamespace`, the secret lies in a namespace where your provider has no rights. Without this line, the key would lie beside the sandboxes, where a pod can mount it.

**This simple form has a price.** The Workers and the portal do not see this share. They would need one more mount for each person, and a restart each time. For more than a few people, use one SMB share for everybody, which the Workers mount once. Then give each person a volume that opens only their folder on it. The storage driver has the parameter [`folderName`](https://github.com/kubernetes-sigs/azurefile-csi-driver/blob/master/docs/driver-parameters.md) for this. We did not try this form.

```yaml
# aks-with-windows.yaml
apiVersion: v1
kind: Pod
metadata:
  name: sandbox-7-a1
  namespace: contoso-sandboxes
  labels: { app: sandbox, contoso.com/sandbox: "7", contoso.com/allocation: a1 }
  annotations: { cluster-autoscaler.kubernetes.io/safe-to-evict: "false" }
spec:
  os: { name: windows }
  automountServiceAccountToken: false
  enableServiceLinks: false
  restartPolicy: Never
  nodeSelector: { kubernetes.io/os: windows, contoso.com/pool: win }
  tolerations: [{ key: contoso.com/sandbox, value: "true", effect: NoSchedule }]
  securityContext:
    runAsNonRoot: true
    windowsOptions: { runAsUserName: ContainerUser }
  initContainers:
    - name: wait-for-rules               # the sandbox starts only when a closed address stays closed
      image: mcr.microsoft.com/windows/servercore:ltsc2025
      command:
        - powershell
        - -Command
        - >-
          $closed = 0; $end = (Get-Date).AddSeconds(120);
          while ($closed -lt 3) {
          if ((Get-Date) -gt $end) { Write-Output 'The network rules do not work.'; exit 1 };
          $c = New-Object Net.Sockets.TcpClient;
          try { $blocked = -not $c.ConnectAsync('169.254.169.254', 80).Wait(1500) }
          catch { $blocked = $_.Exception.GetBaseException().SocketErrorCode -eq 'AccessDenied' };
          $c.Close();
          if ($blocked) { $closed++ } else { $closed = 0; Start-Sleep -Milliseconds 200 }
          }
      resources:
        requests: { cpu: 250m, memory: 512Mi }
        limits: { cpu: "1", memory: 512Mi }
  containers:
    - name: tools
      image: mcr.microsoft.com/windows/servercore:ltsc2025
      command: [powershell, -Command, "while ($true) { Start-Sleep -Seconds 60 }"]
      workingDir: 'C:\ws'
      resources:
        requests: { cpu: "1", memory: 4Gi }
        limits: { cpu: "2", memory: 4Gi }
      volumeMounts:
        - { name: folder, mountPath: 'C:\ws' }
        - { name: work, mountPath: 'C:\work' }
        - { name: key, mountPath: 'C:\key', readOnly: true }
  volumes:
    - { name: folder, persistentVolumeClaim: { claimName: folders-alice-win } }
    - { name: work, emptyDir: { sizeLimit: 20Gi } }   # a pod that writes more is removed
    - { name: key, secret: { secretName: sandbox-7-a1 } }
```

**Why the init container?** A new Windows pod can start before the network rules work. In our tests, 7 of 8 new pods reached the address `169.254.169.254` in their first second. There, a program can ask for the identity of the machine. The init container tries this address until it fails three times in a row, and only then does the sandbox start. If the address is still open after 120 seconds, the pod fails and nothing runs in it.

In our tests, a longer script with the same idea protected 10 of 10 pods, and the start took about 10 seconds more. It also tried the API of the cluster, the name service and an address on the internet. We checked the short script above only on our own computer, not on a cluster. Also, it proves only that one address is closed. Add the others that matter to you.

**Check the pod.** The commands ask the same questions as on Linux:

```bash
kubectl apply -f folders-windows.yaml
bash start.sh aks-with-windows.yaml
kubectl wait -n contoso-sandboxes --for=condition=Ready pod/sandbox-7-a1 --timeout=20m
kubectl exec -n contoso-sandboxes sandbox-7-a1 -- powershell -Command '
  cmd /c ver; whoami
  Set-Content C:\ws\hello.txt hello; Get-Content C:\ws\hello.txt
  foreach ($a in @(@("kube-dns.kube-system.svc.cluster.local", 53), @("169.254.169.254", 80), @("1.1.1.1", 443))) {
    try { $ok = (New-Object Net.Sockets.TcpClient).ConnectAsync($a[0], $a[1]).Wait(3000) } catch { $ok = $false }
    $a[0] + $(if ($ok) { " open" } else { " closed" })
  }'
kubectl delete -f aks-with-windows.yaml
```

The first address must be open, and the other two must be closed.

### What differs from Linux

- **Leave out the Linux security fields.** The cluster [refuses a Windows pod](https://kubernetes.io/docs/concepts/windows/intro/) with fields such as `runAsUser`. The user `ContainerUser` has no administrator rights and takes their place.
- **People have a separate Windows folder.** Windows [cannot use NFS shares](https://learn.microsoft.com/en-us/azure/storage/files/files-nfs-protocol) of Azure Files. Let agents work in `C:\work` and copy results to `C:\ws`.
- **Test the folder first.** Windows Server 2025 runs with FIPS here, and Microsoft names [failed SMB mounts](https://learn.microsoft.com/en-us/azure/aks/enable-fips-nodes) as a limit of such pools. A folder from another SMB server worked in our test. We did not test Azure Files.
- **The image is large.** Server Core alone is a download of about 2 GB. AKS machines already contain the current base images, so build yours on the same one. Otherwise, the first start on each machine takes minutes.
- **Tell PilotSwarm the system.** Return `sandboxOs: "windows"` from `getExecutorCapabilities` for this profile.

**Describe the profile:**

```js
// profiles.mjs, third part
export const windows = {
  profileId: "windows", revision: "1", label: "Windows",
  accessSummary: "Own Windows container on a shared Windows machine. Reaches the package sites only.",
  whenToChoose: "For projects that need Windows, for example the .NET Framework.",
  whatToExpect: [
    "The first command takes about 25 seconds, or up to 15 minutes when no machine runs.",
    "It has its own Windows folder. Your Linux folders are not there.",
    "Only C:\\ws stays after a stop. Choose it only for code that you trust.",
  ],
  modes: ["dedicated"], available: true, programs: ["powershell"],
  supportsBackground: true, idleTimeoutSeconds: 3600,
  agentInstructions: "Build in C:\\work and copy results to C:\\ws. Only C:\\ws stays after a stop.",
};
```

**What this example does not protect.** The kernel is shared, as on stock AKS. AKS has no Hyper-V isolation for Windows containers, so there is no Windows example with a virtual machine for each pod. Offer this profile only for code that you trust.

## A disk for each sandbox

A disk keeps builds and caches when a sandbox stops. The first start creates it, a stop keeps it, and only `release` deletes it. You pay for the disk during the whole time, also while the sandbox is stopped.

The disk has the name of the sandbox (`disk-8`), while each pod has the name of its allocation (`sandbox-8-a1`, then `sandbox-8-a2`). So every new pod finds the same disk. The claim has a file of its own, because only the first start may create it:

```yaml
# disk-claim.yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: disk-8
  namespace: contoso-sandboxes
  labels: { app: sandbox, contoso.com/sandbox: "8" }
  annotations: { contoso.com/mark: replace-with-a-random-value }
spec:
  accessModes: [ReadWriteOncePod]        # never two pods at the same time
  storageClassName: managed-csi-premium
  resources: { requests: { storage: 64Gi } }
```

The access mode in this file lets only one pod use the disk. Two pods that write at the same time could destroy its file system. The pod in this example is a Kata pod. To keep it short, it mounts no session folder and no secret:

```yaml
# disk-pod.yaml
apiVersion: v1
kind: Pod
metadata:
  name: sandbox-8-a1
  namespace: contoso-sandboxes
  labels: { app: sandbox, contoso.com/sandbox: "8", contoso.com/allocation: a1 }
  annotations: { cluster-autoscaler.kubernetes.io/safe-to-evict: "false" }
spec:
  runtimeClassName: kata-vm-isolation    # without this line and with the pool linux: stock AKS
  automountServiceAccountToken: false
  enableServiceLinks: false
  restartPolicy: Never
  nodeSelector: { contoso.com/pool: kata }
  tolerations: [{ key: contoso.com/sandbox, value: "true", effect: NoSchedule }]
  securityContext:
    runAsNonRoot: true
    runAsUser: 1000
    runAsGroup: 1000
    fsGroup: 1000                        # so that this user can write on the new disk
    fsGroupChangePolicy: OnRootMismatch  # do not walk over all files at each start
    seccompProfile: { type: RuntimeDefault }
  containers:
    - name: tools
      image: mcr.microsoft.com/azurelinux/base/core:3.0
      command: [bash, -c, "trap 'exit 0' TERM; sleep infinity & wait"]
      workingDir: /work
      resources:
        requests: { cpu: "1", memory: 4Gi }
        limits: { cpu: "2", memory: 4Gi }
      securityContext:
        allowPrivilegeEscalation: false
        capabilities: { drop: [ALL] }
      volumeMounts: [{ name: work, mountPath: /work }]
  volumes:
    - { name: work, persistentVolumeClaim: { claimName: disk-8 } }
```

**Check the disk.** These commands play the first start, a stop, a second start and the release:

```bash
N=contoso-sandboxes
kubectl create -f disk-claim.yaml                                      # first acquire only, after you saved its name and mark
kubectl get pvc -n $N disk-8 -o jsonpath='{.metadata.uid}{"\n"}'       # the unique ID for your record
kubectl create -f disk-pod.yaml                                        # acquire, allocation 1
kubectl wait -n $N --for=condition=Ready pod/sandbox-8-a1 --timeout=10m
kubectl exec -n $N sandbox-8-a1 -- bash -c 'echo "still here" > /work/note.txt'
kubectl delete pod -n $N sandbox-8-a1                                  # stop
kubectl get pvc -n $N disk-8 -o jsonpath='{.metadata.uid}{"\n"}'       # the same ID, or refuse the start
sed 's/a1$/a2/; s/a1 }/a2 }/' disk-pod.yaml | kubectl create -f -      # acquire, allocation 2
kubectl wait -n $N --for=condition=Ready pod/sandbox-8-a2 --timeout=10m
kubectl exec -n $N sandbox-8-a2 -- cat /work/note.txt                  # still here
kubectl delete pod -n $N sandbox-8-a2                                  # stop
kubectl delete pvc -n $N disk-8                                        # release
```

- **Never create a missing disk again.** Refuse the start with `PROFILE_UNAVAILABLE`. A new empty disk would look like lost work, and nobody would know why.
- **Compare the mark and the unique ID** with your record before you mount or delete a disk. They prove that it is yours. The guide explains [the order of these steps](./provider-guide.md#who-connects-a-disk-with-a-sandbox).
- **Deleting the claim deletes the files.** This storage class removes the Azure disk with its claim. Kubernetes waits until no pod uses the claim any more.
- **A machine can hold only a few disks.** The [limit](https://learn.microsoft.com/en-us/azure/aks/create-volume-azure-disk) depends on the machine type, and it also limits the number of sandboxes on it.
- **Say in the profile that `/work` stays.** The guide has [the words for the agent](./provider-guide.md#what-the-agent-must-know-about-work).

## Several profiles in one deployment

One provider can offer all three examples, and a person chooses one for each session. `listProfiles` returns three objects. When a sandbox starts, the provider takes the pod that belongs to the chosen profile.

```mermaid
flowchart LR
    A["acquire,<br/>with the profile"] --> L["linux"] --> L1["Pool linux:<br/>ordinary pod"]
    A --> K["kata"] --> K1["Pool kata:<br/>pod in a virtual machine"]
    A --> W["windows"] --> W1["Pool win:<br/>Windows pod"]
    classDef ps fill:#93c5fd,stroke:#1e3a5f,color:#1e293b
    classDef host fill:#a7f3d0,stroke:#047857,color:#1e293b
    classDef data fill:#fef3c7,stroke:#b45309,color:#1e293b
    class A ps
    class L,K,W data
    class L1,K1,W1 host
```

Save this module beside the YAML files and `profiles.mjs`. It needs the packages `yaml` and `pilotswarm-sdk`:

```js
// several-profiles.mjs
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ToolsSandboxProviderError } from "pilotswarm-sdk";
import { parseAllDocuments } from "yaml";
import { kata, linux, windows } from "./profiles.mjs";

const podOf = (file) => parseAllDocuments(readFileSync(new URL(file, import.meta.url), "utf8"))
  .map((d) => d.toJS()).find((o) => o.kind === "Pod");
const offers = new Map([
  ["linux", { profile: linux, pod: podOf("stock-aks.yaml") }],
  ["kata", { profile: kata, pod: podOf("aks-with-kata.yaml") }],
  ["windows", { profile: windows, pod: podOf("aks-with-windows.yaml") }],
]);

export const listProfiles = async () => [...offers.values()].map((offer) => offer.profile);

const short = (id) => createHash("sha256").update(id).digest("hex").slice(0, 20);   // short and plain enough for a name in Kubernetes

/** For an open allocation that has no pod yet, and only with the intent `invoke`. `binding` comes from the request. */
export function podFor(binding, folder) {     // folder: { claimName, subPath }, for example { claimName: "folders", subPath: "users/bob" }
  const offer = offers.get(binding.profileId);
  if (offer?.profile.revision !== binding.profileRevision) {
    throw new ToolsSandboxProviderError({ code: "PROFILE_UNAVAILABLE", retryable: false, message: `The profile "${binding.profileId}" is not offered any more.` });
  }
  const pod = structuredClone(offer.pod);
  const mount = pod.spec.containers[0].volumeMounts.find((m) => m.name === "folder");
  if (mount.subPath) {                       // the share of the Linux profiles has the folders of all people
    if (!folder.subPath) throw new ToolsSandboxProviderError({ code: "WORKSPACE_UNAVAILABLE", retryable: false, message: "No folder was chosen for this person." });
    mount.subPath = folder.subPath;
  }
  pod.metadata.name = `sandbox-${short(binding.allocationId)}`;
  pod.metadata.labels = { app: "sandbox", "contoso.com/sandbox": short(binding.sandboxId), "contoso.com/allocation": short(binding.allocationId) };
  for (const volume of pod.spec.volumes) {
    if (volume.name === "folder") volume.persistentVolumeClaim.claimName = folder.claimName;
    if (volume.name === "key") volume.secret.secretName = pod.metadata.name;
  }
  return pod;
}
```

- **The function makes only the pod.** Create its secret right after it, with the same name and with the pod as owner.
- **It mounts only one folder,** at a fixed path and with write access. Check before that this folder belongs to the owner of the sandbox. Refuse every other request with `WORKSPACE_UNAVAILABLE` until your code supports it, for example a read-only folder.
- **The folder must fit the system.** For Linux and Kata, pass the claim `folders` and the folder of the person. For Windows, pass the claim of the person, such as `folders-alice-win`, and no `subPath`.
- **Empty pools cost nothing, but they start slowly.** With `--min-count 0`, the [autoscaler](https://learn.microsoft.com/en-us/azure/aks/cluster-autoscaler) removes a machine that is empty for about ten minutes. The next start waits for a new one. Keep one machine if people work all day.
- **One cluster for all three needs Calico.** You can also use two clusters, one with Cilium for Linux and Kata, and one for Windows. Your record must then name the cluster of each pod, and the Workers need a way into both.

### When you change an image

You add Python to the image of the profile `linux`. What happens to the sandboxes that people already have?

You write the new image into `stock-aks.yaml`, and `revision: "2"` into `profiles.mjs`. Then you update your Workers and your portal:

- **A sandbox that runs** keeps its pod, with the old image and revision 1. Your provider still finds it through its record, so it does not call `podFor`.
- **A sandbox that is stopped** starts again with revision 2. For each new start, PilotSwarm takes the revision that `listProfiles` returns at that time. So `podFor` gets a `binding` with revision 2, which is the one in its list. Nobody has to do anything.

`podFor` therefore needs only the newest revision. It refuses another one, because this can happen only during the update, when an old and a new Worker run side by side. The guide shows [how to update without such an error](./provider-guide.md#old-and-new-workers-at-the-same-time).

This works only for the same kind of sandbox. A stopped sandbox does not start with a changed `accessSummary`, another operating system or without its mode. For such a change, offer a new profile beside the old one, as the guide says in [Change your provider later](./provider-guide.md#change-your-provider-later).

## What to watch

The following points decide whether people lose work or money after the first weeks. Most of them appear only when machines fail or change.

- **"Deleted" does not mean "gone".** When a machine does not answer, Kubernetes [keeps its pods](https://kubernetes.io/docs/tasks/run-application/force-delete-stateful-set-pod/) in the state `Terminating`. Their commands may still run. Throw `RELEASE_UNCONFIRMED` until the API answers that the pod does not exist.
- **Never use `--force` in a stop.** It removes only the entry in the cluster, and the old commands can still write. Restart or delete the machine instead, and then the pod goes too.
- **Send the unique ID with each delete.** Then a late call cannot delete a newer pod with the same name. This is the body of the request:

  ```json
  { "apiVersion": "v1", "kind": "DeleteOptions", "preconditions": { "uid": "the uid in your record" } }
  ```

- **Name images by [digest](https://kubernetes.io/docs/concepts/containers/images/).** A tag can move to another image, and then two sandboxes of one profile differ. Write `image: name@sha256:...`, and give the profile a new revision with each new digest.
- **A full temporary folder ends the pod.** Kubernetes removes a pod that writes more than `sizeLimit` into its `emptyDir`. The examples allow 10 GiB in `/tmp` and 20 GiB in `C:\work`. Set limits that fit your machines.
- **Say which limit is full.** The quota of the namespace, the processors of your subscription and the disks of a machine all have limits. Name the right one in your message, so that the reader knows whom to ask.
- **Plan upgrades of the machines.** AKS [empties each machine](https://learn.microsoft.com/en-us/azure/aks/upgrade-cluster) before it replaces it, and this ends the sandboxes on it. Choose a quiet time. The next command then starts a new pod.
- **Upgrade the machines often.** Linux images come weekly, and [Windows images monthly](https://learn.microsoft.com/en-us/azure/aks/upgrade-node-image). Build your own Windows image again at the same time.

## Clean up

What happens to the files of your people when you delete things? It depends on what you delete:

| You delete | Sandboxes and their disks | The folders of people |
|---|---|---|
| The namespace `contoso-sandboxes` | Gone | Stay, because the storage classes say `Retain` |
| The whole cluster | Gone | Stay, because they lie in `contoso-files-rg` |
| The group `contoso-files-rg` | Stay | **Gone.** The lock refuses this until you remove it |

Without the line `resourceGroup` in your storage classes, the second row would be different. The shares would then lie in the group of the cluster, and they would go with it. Check where yours are before you delete a cluster. Each line of the first command must begin with `contoso-files-rg`:

```bash
kubectl get pv -o jsonpath='{range .items[?(@.spec.csi.driver=="file.csi.azure.com")]}{.spec.csi.volumeHandle}{"\n"}{end}'
az storage account list --resource-group contoso-files-rg --query '[].name' --output tsv
```

**The next commands delete all sandboxes and all their disks, with every file on them.** Copy what you still need into the session folders first, and check once more which cluster `kubectl` uses.

```bash
kubectl delete pod -n contoso-agents look
kubectl delete namespace contoso-sandboxes contoso-storage
kubectl delete storageclass contoso-folders contoso-folders-win
kubectl get pv                                    # the volumes with people's files are still here
az aks nodepool delete --resource-group contoso-rg --cluster-name contoso-aks --name linux
```

The last command deletes only the pool `linux`. Repeat it for `kata` and `win` if you created them. The cluster itself costs money until you delete it too.

You also pay for the shares until you delete them. Do you want to use them in a new cluster? Then open the network of the storage account for that cluster first. It knows only the old one. If nobody needs the files any more, remove the lock and delete the shares in Azure by hand.

When everything on this page works, test your provider with the [twelve cases for a real cluster](./provider-guide.md#how-to-prove-it).
