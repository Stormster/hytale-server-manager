import { Globe, Plug, Terminal } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import {
  useAddRemoteConnection,
  useRemoteCommand,
  useRemoteConnections,
  useTestRemoteInfo,
} from "@/api/hooks/useRemote";
import { FormRow } from "@/components/common/FormRow";
import { PageHeader } from "@/components/common/PageHeader";
import { SectionHeader } from "@/components/common/SectionHeader";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

export function RemoteView() {
  const { data, refetch } = useRemoteConnections();
  const addConn = useAddRemoteConnection();
  const testInfo = useTestRemoteInfo();
  const runCmd = useRemoteCommand();

  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [command, setCommand] = useState("list");
  const [output, setOutput] = useState<string | null>(null);

  const connections = data?.connections ?? [];
  const selected = connections.find((c) => c.id === selectedId) ?? connections[0] ?? null;

  const handleAdd = () => {
    if (!name.trim() || !baseUrl.trim() || !apiKey.trim()) {
      toast.error("Name, server URL, and API key are required.");
      return;
    }
    addConn.mutate(
      { name: name.trim(), base_url: baseUrl.trim(), api_key: apiKey.trim() },
      {
        onSuccess: (conn) => {
          setName("");
          setBaseUrl("");
          setApiKey("");
          setSelectedId(conn.id);
        },
      },
    );
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex-1 overflow-y-auto">
        <div className="page-wrap space-y-4 px-6 py-5">
          <PageHeader
            title="Remote server"
            subtitle="Dev-only: manage hosted servers via the Hytale Remote plugin. Set HSM_ENABLE_REMOTE=1 to use."
            actions={
              <Button variant="outline" size="sm" onClick={() => refetch()}>
                Refresh list
              </Button>
            }
          />

          <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
            <div className="space-y-4">
              <Card className="space-y-3 p-4">
                <SectionHeader icon={Plug}>Saved connections</SectionHeader>
                <div className="flex flex-wrap gap-2">
                  {connections.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No connections saved yet.</p>
                  ) : (
                    connections.map((c) => (
                      <Button
                        key={c.id}
                        size="sm"
                        variant={selected?.id === c.id ? "default" : "outline"}
                        onClick={() => setSelectedId(c.id)}
                      >
                        {c.name}
                      </Button>
                    ))
                  )}
                </div>
              </Card>

              {selected && (
                <Card className="space-y-3 p-4">
                  <SectionHeader icon={Terminal}>Test: {selected.name}</SectionHeader>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={testInfo.isPending}
                    onClick={() => {
                      testInfo.mutate(selected.id, {
                        onSuccess: (info) => toast.success(`Connected: ${JSON.stringify(info)}`),
                        onError: (e) => toast.error((e as Error).message),
                      });
                    }}
                  >
                    Test connection (/info)
                  </Button>
                  <div className="flex flex-wrap gap-2">
                    <Input
                      aria-label="Command"
                      className="max-w-md font-mono text-sm"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                    />
                    <Button
                      disabled={runCmd.isPending}
                      onClick={() => {
                        runCmd.mutate(
                          { connection_id: selected.id, command },
                          {
                            onSuccess: (res) => {
                              setOutput(res.output ?? res.error ?? JSON.stringify(res));
                              if (res.timed_out) toast.warning("Command timed out on server");
                            },
                            onError: (e) => toast.error((e as Error).message),
                          },
                        );
                      }}
                    >
                      Run command
                    </Button>
                  </div>
                  {output && (
                    <pre className="max-h-48 overflow-auto rounded-md border border-border bg-background p-3 font-mono text-xs">
                      {output}
                    </pre>
                  )}
                </Card>
              )}
            </div>

            <Card className="space-y-3 self-start p-4">
              <SectionHeader icon={Globe}>Add connection</SectionHeader>
              <FormRow htmlFor="remote-name" label="Name">
                <Input
                  id="remote-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="My hosted server"
                />
              </FormRow>
              <FormRow htmlFor="remote-url" label="Server URL">
                <Input
                  id="remote-url"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://host:7003/Stormster/HytaleRemote"
                />
              </FormRow>
              <FormRow htmlFor="remote-key" label="API key">
                <Input
                  id="remote-key"
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="From plugin setup page or /pair"
                />
              </FormRow>
              <Button onClick={handleAdd} disabled={addConn.isPending}>
                Save connection
              </Button>
            </Card>
          </div>
        </div>
      </div>
    </div>
  );
}
