import { useState } from "react";
import { useNavigate } from "react-router";
import { BookOpen, Plus } from "lucide-react";
import { Button, PageHeader } from "../ui";
import { KnowledgeManagerModal } from "../features/workflow/managers";
import { useKnowledgeStore } from "../features/workflow/knowledge";
import "./WorkflowPage.css";
import "./KnowledgePage.css";

/** 知识库：独立页面，与 工作台设置 → 知识库 共用同一套管理面板（列表页骨架 + 无头面板） */
export function KnowledgePage() {
  const navigate = useNavigate();
  const bases = useKnowledgeStore((s) => s.bases);
  const [createTick, setCreateTick] = useState(0);
  return (
    <div className="wf-page wf-page--list kb-page">
      <div className="wf-list__head">
        <PageHeader
          breadcrumb={[{ label: "工作台", onClick: () => navigate("/") }, { label: "知识库" }]}
          icon={<BookOpen size={18} />}
          title={<>知识库<span className="wf-list__stat">共 {bases.length} 个</span></>}
          actions={
            <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={() => setCreateTick((n) => n + 1)}>
              新建知识库
            </Button>
          }
        />
      </div>
      <div className="kb-page__panel">
        <KnowledgeManagerModal embedded headless requestCreate={createTick} />
      </div>
    </div>
  );
}
