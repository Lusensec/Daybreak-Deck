import { useState } from "react";
import { Package, Palette, Plus, Trash2 } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  EmptyState,
  Field,
  IconButton,
  Input,
  PageHeader,
  Radio,
  SearchInput,
  Select,
  Skeleton,
  Spinner,
  Switch,
  Tag,
  Textarea,
} from "../ui";
import "./UiPreviewPage.css";

/** 仅开发态可用的原语预览页（/__ui）：检查浅/深色、禁用态与焦点态。
 *  生产构建不注册路由（App.tsx 内 import.meta.env.DEV 守卫）。 */
export function UiPreviewPage() {
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [pick, setPick] = useState("a");
  const [on, setOn] = useState(true);
  const [checked, setChecked] = useState(true);
  const [radio, setRadio] = useState("1");

  return (
    <div className="ui-preview">
      <PageHeader
        icon={<Palette size={18} />}
        title="UI 原语预览"
        description="仅开发态可用：用于核对按钮、表单、展示与反馈原语在浅色 / 深色下的表现。"
        actions={
          <Button size="sm" variant="secondary" onClick={() => window.location.reload()}>
            重新加载
          </Button>
        }
      />

      <Card padding="md">
        <div className="ui-preview__title">按钮</div>
        <div className="ui-preview__row">
          <Button variant="primary" icon={<Plus size={14} />}>主按钮</Button>
          <Button variant="secondary">次按钮</Button>
          <Button variant="ghost">幽灵按钮</Button>
          <Button variant="danger" icon={<Trash2 size={14} />}>危险按钮</Button>
          <Button variant="primary" loading>加载中</Button>
          <Button variant="secondary" disabled>禁用</Button>
          <IconButton label="设置"><Palette size={16} /></IconButton>
        </div>
      </Card>

      <Card padding="md">
        <div className="ui-preview__title">表单</div>
        <div className="ui-preview__row">
          <Field label="文本输入" description="支持说明文字">
            <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="请输入" />
          </Field>
          <Field label="错误态" error="该字段必填">
            <Input invalid value="" onChange={() => {}} placeholder="错误示例" />
          </Field>
          <Field label="下拉选择">
            <Select value={pick} onChange={(e) => setPick(e.target.value)}>
              <option value="a">选项 A</option>
              <option value="b">选项 B</option>
            </Select>
          </Field>
          <Field label="搜索">
            <SearchInput value={query} onValueChange={setQuery} placeholder="搜索" />
          </Field>
        </div>
        <div className="ui-preview__row">
          <Field label="多行文本">
            <Textarea rows={3} placeholder="多行输入" />
          </Field>
        </div>
        <div className="ui-preview__row">
          <div className="ui-preview__stack">
            <span className="ui-preview__label"><Switch checked={on} onCheckedChange={setOn} label="开关（开）" /> 开关（开）</span>
            <span className="ui-preview__label"><Switch checked={false} onCheckedChange={() => {}} label="开关（关）" /> 开关（关）</span>
            <span className="ui-preview__label"><Switch checked disabled onCheckedChange={() => {}} label="开关（禁用）" /> 开关（禁用）</span>
            <Checkbox checked={checked} onChange={(e) => setChecked(e.target.checked)} label="复选框" />
            <Radio name="ui-preview-radio" value="1" checked={radio === "1"} onChange={() => setRadio("1")} label="单选 A" />
            <Radio name="ui-preview-radio" value="2" checked={radio === "2"} onChange={() => setRadio("2")} label="单选 B" />
          </div>
        </div>
      </Card>

      <Card padding="md">
        <div className="ui-preview__title">展示与反馈</div>
        <div className="ui-preview__row">
          <Badge>中性徽标</Badge>
          <Badge tone="accent">强调</Badge>
          <Badge tone="success">成功</Badge>
          <Badge tone="warning">警告</Badge>
          <Badge tone="danger">危险</Badge>
          <Tag>标签</Tag>
          <Spinner />
        </div>
        <div className="ui-preview__row">
          <Skeleton width={160} height={16} />
          <Skeleton width={120} height={32} />
          <Skeleton width={200} height={48} />
        </div>
      </Card>

      <Card padding="none">
        <EmptyState
          icon={<Package size={20} />}
          title="空态示例"
          description="列表为空时展示标题、说明与一个可选操作。"
          action={<Button size="sm" variant="secondary">可选操作</Button>}
        />
      </Card>
    </div>
  );
}
